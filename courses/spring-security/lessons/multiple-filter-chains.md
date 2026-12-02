# Multiple Filter Chains

Your shipping application has two entrances. Dispatchers open `/office/home` in a browser and sign in once. The browser then sends a session cookie, an identifier the server uses to find the saved sign-in. Shipping partners call `/api/shipments` with a bearer token, a credential they present on each request.

You add partner support to the policy that already protects the office. The first integration test sends an API request without a token. Instead of `401 Unauthorized`, it gets `302 Found` and a link to a sign-in page. The partner's HTTP client follows the redirect and tries to parse the resulting HTML as shipment data.

The fix is not to change every rejection to `401`. Dispatchers still need the redirect. The two entrances disagree about how to verify a caller, where to remember a sign-in, and what to return when a credential is missing. Choose those rules by the requested entrance, not by whichever credential happens to arrive.

After the change, `/api/shipments` challenges for a bearer token, `/office/home` redirects to sign-in, and an unassigned route is denied. Spring Security makes the choice before the controller runs. It uses filters, components that can examine an HTTP request, pass it onward, or stop it with a response.

**A security filter chain is an ordered list of filters paired with a rule that decides which requests use that list.**

## One Request, One Chain

A *request matcher* is a predicate: given a request, it answers yes or no. Spring Security checks chain matchers in order and runs the filters from the first chain that matches. It does not combine lists or try another chain when the selected one rejects a request.

```mermaid
flowchart TD
    R["Incoming request"] --> A{"API paths"}
    A -->|"Yes"| B["Partner API chain"]
    A -->|"No"| O{"Office pages or generated UI routes"}
    O -->|"Yes"| W["Office chain"]
    O -->|"No"| F["Fallback chain"]
```

1. **Incoming request** reaches Spring Security before the application controller. Security needs to select the policy before it decides which credentials to inspect.
2. **API paths** checks whether the path belongs to `/api/**`. On **Yes**, the **Partner API chain** handles the request, even if no bearer token was sent. On **No**, selection moves on.
3. **Office pages or generated UI routes** checks `/office/**`, `/login`, `/logout`, and `GET /default-ui.css`. Only the stylesheet matcher restricts the HTTP method at this stage. On **Yes**, the **Office chain** handles the request.
4. On **No**, the **Fallback chain** matches what remains. Normal requests that reach it are denied, so a newly added route is not public merely because nobody classified it.

There are two levels of matching. `http.securityMatcher(...)` defines the boundary of a whole chain. Inside that boundary, `authorizeHttpRequests(...).requestMatchers(...)` selects a permission rule. For example, `/api/**` selects the API chain, but only `GET /api/shipments` has a rule that can grant access. An API `POST` still goes through the API filters; it does not go looking for a chain that allows it.

`@Order` sets chain precedence: lower numbers are considered first. If `/api/**` and `/api/partners/**` are both chain matchers, the more specific pattern does not get priority on its own. Put it first if it must have a different policy, or make the boundaries disjoint so the order is less important.

Start with one chain if the only difference is who may call a route. Two groups of users with different permissions can share the same way of signing in and the same failure behavior. Add a chain when the routes need different filters or different settings for those filters. Each chain you add introduces another boundary to test.

**Key points**
- `securityMatcher` selects a chain; authorization matchers select a rule inside it.
- The first matching chain wins, even if it rejects the request.
- Give unassigned routes an explicit policy with a final catch-all chain.

## Build Three Chains

Authentication verifies a caller's identity or credential. Authorization decides whether that caller may do the requested work. The API authenticates a signed JSON Web Token (JWT), a compact credential carrying claims such as its issuer and permissions. The office authenticates a username and password, then keeps the successful sign-in in an HTTP session.

```mermaid
flowchart LR
    A["Partner API chain"] --> T["Verify bearer token"]
    T --> S["Require shipments.read"]
    O["Office chain"] --> L["Restore or establish a sign-in"]
    L --> D["Require dispatcher role"]
    F["Fallback chain"] --> X["Deny normal requests"]
```

1. The **Partner API chain** uses **Verify bearer token** to turn a valid token into an authenticated caller. **Require shipments.read** grants access to the shipment read endpoint only if that caller has the named permission.
2. The **Office chain** uses **Restore or establish a sign-in** to recover an existing session or process the sign-in form. **Require dispatcher role** protects the office pages; the sign-in and sign-out UI routes have their own rules.
3. The **Fallback chain** uses **Deny normal requests** so routes not assigned to either entrance cannot be used directly. It makes one narrow exception for an internal error handler.

Use Spring Boot's managed dependencies with `spring-boot-starter-webmvc`, `spring-boot-starter-security`, and `spring-boot-starter-security-oauth2-resource-server`. A resource server is the application that accepts and validates access tokens; it does not issue them. Place the following types under the same application package so Boot discovers the configuration and the controller.

```java
package com.example.shipments;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ShipmentApplication {
    public static void main(String[] args) {
        SpringApplication.run(ShipmentApplication.class, args);
    }
}
```

```java
package com.example.shipments;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ShipmentEndpoints {
    @GetMapping("/api/shipments")
    public String shipments() {
        return "shipment-42";
    }

    @GetMapping("/office/home")
    public String officeHome() {
        return "Shipment office";
    }
}
```

The API issuer is the identity system that signs the token. The audience identifies the service the token is meant for: a token issued for a billing service should not be accepted by the shipping service just because the signature is valid. A JSON Web Key Set (JWKS) is the issuer's published set of verification keys. Replace the example issuer and key URL with your provider's actual values. Set `SHIPMENTS_OFFICE_PASSWORD` locally before starting the example.

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: https://identity.example.com
          jwk-set-uri: https://identity.example.com/oauth2/jwks
          audiences:
            - shipments-api

shipments:
  office:
    password: ${SHIPMENTS_OFFICE_PASSWORD}
```

The API uses `STATELESS`: Spring Security does not use an HTTP session to restore or store authentication for that chain. The example explicitly disables request caching. Even without that call, `STATELESS` defaults to a no-op request cache rather than a session-backed cache that saves interrupted requests for after sign-in. Cross-site request forgery (CSRF) is when another site causes a browser to send a request with credentials the browser attaches automatically. The example disables CSRF only for the API, which authenticates exclusively with a bearer token explicitly supplied in the `Authorization` header. It leaves CSRF protection enabled for the office.

```java
package com.example.shipments;

import jakarta.servlet.DispatcherType;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.oauth2.server.resource.web.BearerTokenAuthenticationEntryPoint;
import org.springframework.security.oauth2.server.resource.web.access.BearerTokenAccessDeniedHandler;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.Http403ForbiddenEntryPoint;
import org.springframework.security.web.servlet.util.matcher.PathPatternRequestMatcher;
import org.springframework.security.web.util.matcher.OrRequestMatcher;

@Configuration(proxyBeanMethods = false)
@EnableWebSecurity
public class ShipmentSecurity {
    @Bean
    @Order(1)
    SecurityFilterChain partnerApi(HttpSecurity http) throws Exception {
        var paths = PathPatternRequestMatcher.withDefaults();
        return http
                .securityMatcher(paths.matcher("/api/**")) // Select the chain before checking permissions.
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers(paths.matcher(HttpMethod.GET, "/api/shipments"))
                        .hasAuthority("SCOPE_shipments.read")
                        .anyRequest().denyAll())
                .sessionManagement(sessions ->
                        sessions.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .requestCache(cache -> cache.disable())
                .csrf(csrf -> csrf.disable())
                .exceptionHandling(errors -> errors
                        .authenticationEntryPoint(new BearerTokenAuthenticationEntryPoint())
                        .accessDeniedHandler(new BearerTokenAccessDeniedHandler()))
                .oauth2ResourceServer(server -> server.jwt(Customizer.withDefaults()))
                .build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain office(HttpSecurity http) throws Exception {
        var paths = PathPatternRequestMatcher.withDefaults();
        var loginStylesheet = paths.matcher(HttpMethod.GET, "/default-ui.css");
        return http
                .securityMatcher(new OrRequestMatcher(
                        paths.matcher("/office/**"),
                        paths.matcher("/login"), // The generated form needs both GET and POST.
                        paths.matcher("/logout"),
                        loginStylesheet))
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers(loginStylesheet).permitAll()
                        .anyRequest().hasRole("DISPATCHER"))
                .formLogin(form -> form.defaultSuccessUrl("/office/home").permitAll())
                .logout(logout -> logout.logoutSuccessUrl("/login?logout").permitAll())
                .build();
    }

    @Bean
    @Order(3)
    SecurityFilterChain fallback(HttpSecurity http) throws Exception {
        var errorPath = PathPatternRequestMatcher.withDefaults().matcher("/error");
        return http
                .sessionManagement(sessions ->
                        sessions.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .requestCache(cache -> cache.disable())
                .exceptionHandling(errors ->
                        errors.authenticationEntryPoint(new Http403ForbiddenEntryPoint()))
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers(request -> request.getDispatcherType() == DispatcherType.ERROR
                                && errorPath.matches(request)).permitAll() // Allow internal rendering only.
                        .anyRequest().denyAll())
                .build();
    }

    @Bean
    PasswordEncoder officePasswordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    @Bean
    UserDetailsService officeUsers(
            PasswordEncoder encoder, @Value("${shipments.office.password}") String password) {
        return new InMemoryUserDetailsManager(User.withUsername("dispatcher")
                .password(encoder.encode(password))
                .roles("DISPATCHER")
                .build());
    }
}
```

An *authority* is a permission label attached to an authenticated caller. The default JWT conversion maps a scope, a permission named in the token, such as `shipments.read` to the authority `SCOPE_shipments.read`. The office's `hasRole("DISPATCHER")` checks for `ROLE_DISPATCHER`. These are two different permissions issued through two different sign-in mechanisms.

An `AuthenticationEntryPoint` decides what response to start when authentication is needed. The API specifies a bearer challenge rather than letting the client's preferred response format influence that choice. An `AccessDeniedHandler` handles a refusal when the caller is already authenticated. An absent API token and a valid token without the read scope therefore get different responses: `401` and `403`, respectively.

The fallback omits `securityMatcher`, so it matches any request that reaches it. An *error dispatch* is a second pass through the application when the servlet container hands a failure to an error handler. The exception in the fallback permits that pass to `/error`; typing `/error` into the address bar still produces a normal request and is denied. The office's one in-memory account and generated sign-in page are teaching fixtures, not a production account or UI design.

**Key points**
- Keep the API's bearer challenge and the office's sign-in redirect separate.
- Include the form's submission URL in the chain that installs form login.
- Disable CSRF only where authentication does not rely on browser-attached credentials.

## Under the Hood

At startup, each `SecurityFilterChain` bean method receives its own `HttpSecurity` builder. Calls such as `oauth2ResourceServer(...)` and `formLogin(...)` configure that builder. They do not run authentication and do not establish the order in which individual filters run. When `build()` runs, `HttpSecurity` sorts the configured filters into their security order and creates a `DefaultSecurityFilterChain` containing a matcher and a filter list.

`WebSecurityConfiguration` assembles the ordered chain beans through `WebSecurity`. In the normal setup, the resulting `FilterChainProxy` is the Spring bean named `springSecurityFilterChain`. The servlet container calls a `DelegatingFilterProxy`, which connects the container's filter pipeline to that Spring bean. This arrangement lets one container filter entry lead to several policies built and managed by Spring.

At request time, the proxy uses an `HttpFirewall` before it tests chain matchers. The default `StrictHttpFirewall` rejects certain ambiguous request forms and wraps accepted requests for matching. `FilterChainProxy` then walks its ordered list. Each `DefaultSecurityFilterChain.matches(...)` delegates to its `RequestMatcher`. Once one returns true, the proxy takes that chain's filter list and stops looking.

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Proxy
    participant B as Bearer
    participant T as Authentication manager
    participant A as Access
    participant M as MVC
    C->>P: GET /api/shipments with a valid read-scope token
    P->>P: Apply HTTP firewall
    P->>P: Select first matching chain
    P->>B: Run selected filters up to bearer authentication
    B->>T: Authenticate the bearer credential
    T-->>B: Return authentication after JWT verification and conversion
    B->>B: Store authentication in the security context
    B->>A: Continue through the selected filters
    A->>A: Check method, path and scope
    A->>M: Continue through the servlet pipeline to MVC
    M-->>P: Return through filters, clearing the security context as they unwind
    P->>P: Clear security context on exit
    P-->>C: Complete 200 response
```

1. **Client** sends `GET /api/shipments` with a bearer token. **Proxy** is the `FilterChainProxy` reached through the servlet filter registration.
2. **Proxy** selects the first matching chain. It matches `/api/**` before considering any office or fallback routes.
3. **Proxy** runs the selected filters up to **Bearer**, the `BearerTokenAuthenticationFilter`. That filter reads the presented credential and asks an authentication manager to verify it.
4. **Bearer** obtains a verified identity with its authorities and makes it available to later filters. It continues to **Access**, which represents the authorization stage, rather than making the endpoint permission decision itself.
5. **Access** checks the method and path to find the authorization rule, then checks for `SCOPE_shipments.read`. It continues only when the rule grants access.
6. **MVC** invokes the controller, which returns `shipment-42`. Control returns through the filters to **Proxy**; the selected chain does not jump into an office filter on its way back.
7. The filter pipeline clears the security context as it unwinds, and **Proxy** also clears it on exit. **Client** gets the successful `200` response.

The selected filter list is reused across requests. A per-invocation filter chain keeps track of the next filter to call and, at the end, continues the original servlet filter chain. In a normal synchronous request these calls run on the same request thread. Selecting a chain neither creates a new thread nor gives the filters a private thread pool.

The *security context* holds the current authentication. Early in the filter list, `SecurityContextHolderFilter` makes a context from the configured `SecurityContextRepository` available for the request, loading it on demand. By default, `SecurityContextHolder` associates the context with the current thread. Clearing it matters because the servlet container can reuse that thread for a different caller.

For the API, `BearerTokenAuthenticationFilter` passes a `BearerTokenAuthenticationToken` to an `AuthenticationManager`. A `ProviderManager` routes it to `JwtAuthenticationProvider`. The provider calls `JwtDecoder` to verify the token and validate its claims, and uses `JwtAuthenticationConverter` to obtain the authenticated identity and its authorities. The filter puts that authentication in the context so downstream code can use it on this request. The next ordinary API request must authenticate again.

Later, `AuthorizationFilter` asks its authorization manager for a decision. The request rules are represented by `RequestMatcherDelegatingAuthorizationManager`, which considers those rules in declaration order. If authorization is denied, `ExceptionTranslationFilter`, which called into the later filters, translates the security exception into an HTTP response. With no bearer token, the protected endpoint leads to the authentication entry point. With a valid token but insufficient authority, it leads to the access-denied handler. A rejected JWT is handled earlier, by the bearer authentication filter's failure path.

On an office form submission, `UsernamePasswordAuthenticationFilter` instead passes the submitted credentials to an authentication manager. `DaoAuthenticationProvider` loads the account through `UserDetailsService` and checks the password using `PasswordEncoder`. Successful form authentication saves the context through a repository that can persist it in the HTTP session. The success handler issues a redirect; the browser makes a new request, on which the office chain can restore that context.

### See It Yourself

Add this logging setting to `application.yml` locally:

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
```

Start the sample and make three requests without credentials. They do not require a real issuer or signing key.

```bash
curl -i http://localhost:8080/api/shipments
curl -i http://localhost:8080/office/home
curl -i http://localhost:8080/unmapped
```

Look for the matcher attempts and the filters invoked after a match. Compare the first response's `401` and `WWW-Authenticate` header with the second response's `302` and `Location` header. The third request gets `403` from the fallback. To inspect the stopping point in a debugger, break in `FilterChainProxy#getFilters(HttpServletRequest)` and compare the returned filter lists.

**Key points**
- Startup builds the chain matchers and filter lists; a request selects one of those lists.
- Outside-in filter calls let `ExceptionTranslationFilter` handle a downstream authorization refusal.
- Authentication is set for the request and cleared from the thread when processing unwinds.

## Production Failure Modes

The first configuration mistake is to leave the chain boundary out. The second is to scope a chain so tightly that it excludes the endpoints its own filters handle. These two methods compile, but are intentionally not registered as beans:

```java
package com.example.shipments;

import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

final class RejectedChainExamples {
    SecurityFilterChain apiWithoutBoundary(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers(HttpMethod.GET, "/api/shipments") // This does not scope the chain.
                        .hasAuthority("SCOPE_shipments.read")
                        .anyRequest().denyAll())
                .oauth2ResourceServer(server -> server.jwt(Customizer.withDefaults()))
                .build();
    }

    SecurityFilterChain officeWithoutLoginRoutes(HttpSecurity http) throws Exception {
        return http
                .securityMatcher("/office/**") // The default GET and POST /login cannot reach this chain.
                .authorizeHttpRequests(rules -> rules.anyRequest().hasRole("DISPATCHER"))
                .formLogin(Customizer.withDefaults())
                .build();
    }
}
```

The first method retains the default match-anything boundary. Putting such a chain first makes later chains unreachable under first-match selection; startup validation can reject that configuration. The right version, `partnerApi`, sets the `/api/**` boundary separately from the endpoint permission. Do not assume startup validation will catch every overlap between different path patterns.

The second method can redirect a dispatcher to `/login`, yet cannot serve or process the request that follows. The right version, `office`, explicitly includes `/login`, `/logout`, and the stylesheet for the generated UI. `permitAll()` cannot fix a path that never reaches the chain. It changes authorization inside that chain, not chain selection.

A related failure appears during error handling. A *dispatcher type* tells filters whether they are processing an original request or a different kind of dispatch, such as an internal error dispatch. When the security filter is mapped for error dispatches, a failure in an application endpoint can pass through chain selection again, this time for `/error`.

```mermaid
flowchart TD
    E["Internal dispatch to /error"] --> F["Fallback chain"]
    R["Direct request to /error"] --> F
    F --> D{"ERROR dispatch to /error"}
    D -->|"Yes"| P["Allow error rendering"]
    D -->|"No"| X["Deny direct access"]
```

1. An **Internal dispatch to /error** reaches the **Fallback chain** because the target path is not part of the API or office entrance.
2. A **Direct request to /error** also reaches the **Fallback chain**. The path is the same, but how the request arrived is different.
3. **ERROR dispatch to /error** checks both the dispatcher type and the target path. On **Yes**, **Allow error rendering** lets the application's error handler report the original failure.
4. On **No**, **Deny direct access** rejects the ordinary request. Permitting the path alone would lose that distinction; denying both requests could mask the original failure with a security rejection.

Test the paths the application actually receives in deployment. A reverse proxy may remove or add a path prefix before forwarding traffic. The matcher sees the request presented to the application, not the URL a caller saw at the edge. A rewrite that lands an API request outside `/api/**` can make it hit the fallback before token verification ever runs. Inspect the match at the application boundary instead of trying to fix the symptom by widening permissions.

Under load, the two entrances also have different costs. JWT signature verification consumes CPU on authenticated API requests. If the decoder needs a key that is not cached, fetching it can add network latency and occupy request-handling capacity while callers wait. Test key rotation and an unavailable key endpoint, not just a warm run with one key. On the office side, the local session that works on one instance may not exist on the next instance the load balancer selects. Decide how sessions survive instance changes before adding replicas.

**Key points**
- Put chain boundaries in `securityMatcher` and verify that sign-in endpoints are inside the right boundary.
- Test error dispatches and proxy-rewritten paths in a real deployment.
- Budget separately for token verification, key retrieval, and browser session state.

## What Multiple Filter Chains Are NOT

### Layers That Run in Sequence

A second chain is not a second checkpoint that runs after a first one. If the API chain denies an invalid credential, the office chain does not get a chance to accept the request with a session cookie. If a policy needs two checks on the same endpoint, put both checks in the selected chain or in the authorization policy for that operation.

```mermaid
flowchart LR
    R["API request"] --> A["Partner API chain"]
    A -->|"Credential rejected"| X["API rejection"]
    A -->|"Credential accepted"| P["API authorization"]
```

1. An **API request** selects the **Partner API chain** by path before the API checks the credential.
2. On **Credential rejected**, **API rejection** ends the attempt in that chain. There is no retry with office authentication.
3. On **Credential accepted**, **API authorization** still checks permission for the requested operation. A verified caller is not automatically allowed to read shipments.

### A Substitute for Authorization Rules

A route prefix groups requests; it does not grant business permission. The sample allows only a `GET` with a read scope. If you add shipment updates, separately decide which method and permission allow a write. If two partners may read only their own shipments, check ownership where you load or operate on the shipment. The URL and a general read scope cannot establish that the shipment belongs to the caller.

### Isolation Between Applications

These chains share a process, request capacity, application code, and deployment lifecycle. A stateless API chain does not prevent another component from creating an HTTP session, and it does not make cookies disappear from requests. It means that the API chain does not use the office session for authentication. Use separate deployments when the requirement is separate capacity, network exposure, or failure containment, rather than a different HTTP security policy.

**Key points**
- Chains are alternatives, not consecutive stages or fallback sign-in mechanisms.
- Authentication, endpoint permission, and data ownership are different checks.
- Chain boundaries do not provide process or capacity isolation.

## Putting It All Together

Start verification with pairs of requests that differ in one way. Keep the path and change the credential to test authorization. Keep the credential and change the path to test chain selection. A single successful request cannot show whether a different entrance would also have accepted that credential.

```mermaid
flowchart LR
    M["Request matrix"] --> H["Check status and headers"]
    H --> C["Check credential separation"]
    C --> I["Verify the issuer separately"]
    I --> S["Ship the route policy"]
```

1. Build a **Request matrix** covering the API, the office, and an unassigned route, including requests without credentials.
2. **Check status and headers** to distinguish a bearer challenge, a form redirect, and a denial. A test that checks only that access failed can miss a change in how it failed.
3. **Check credential separation** by reusing an office session on the API and sending a bearer header to the office. Neither should authenticate the caller at the other entrance.
4. **Verify the issuer separately** with real signed tokens. A test that replaces the decoder checks chain wiring and permission decisions, not signatures, audience validation, or key rotation.
5. **Ship the route policy** once those checks agree with what the deployed application sees. Update the matrix when you add an entrance, change a prefix, or introduce another sign-in flow.

For the following integration tests, add `spring-boot-starter-webmvc-test` and `org.springframework.security:spring-security-test` as test dependencies. The decoder substitute allows requests to go through the real bearer filter without access to a signing service. The office test signs in through the form filter, not by preloading an authenticated user.

```java
package com.example.shipments;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;

@SpringBootTest(properties = "shipments.office.password=local-test-password")
@AutoConfigureMockMvc
class ShipmentSecurityTests {
    private final MockMvcTester mvc;

    @MockitoBean
    private JwtDecoder decoder;

    @Autowired
    ShipmentSecurityTests(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void missingApiTokenGetsABearerChallenge() {
        var result = mvc.get().uri("/api/shipments").exchange();

        assertThat(result).hasStatus(HttpStatus.UNAUTHORIZED);
        assertThat(result.getMvcResult().getResponse().getHeader(HttpHeaders.WWW_AUTHENTICATE))
                .startsWith("Bearer");
    }

    @Test
    void apiRequiresTheReadScope() {
        when(decoder.decode("read-token")).thenReturn(token("read-token", "shipments.read"));
        when(decoder.decode("write-token")).thenReturn(token("write-token", "shipments.write"));

        assertThat(mvc.get().uri("/api/shipments")
                .header(HttpHeaders.AUTHORIZATION, "Bearer read-token"))
                .hasStatusOk()
                .hasBodyTextEqualTo("shipment-42");
        assertThat(mvc.get().uri("/api/shipments")
                .header(HttpHeaders.AUTHORIZATION, "Bearer write-token"))
                .hasStatus(HttpStatus.FORBIDDEN);
    }

    @Test
    void officeDoesNotAuthenticateABearerHeader() {
        var result = mvc.get().uri("/office/home")
                .header(HttpHeaders.AUTHORIZATION, "Bearer read-token")
                .exchange();

        assertThat(result).hasStatus(HttpStatus.FOUND);
        assertThat(result.getMvcResult().getResponse().getRedirectedUrl()).endsWith("/login");
        assertThat(mvc.get().uri("/login")).hasStatusOk();
        verifyNoInteractions(decoder);
    }

    @Test
    void officeSessionDoesNotAuthenticateAnApiRequest() {
        var login = mvc.post().uri("/login")
                .param("username", "dispatcher")
                .param("password", "local-test-password")
                .with(csrf())
                .exchange();

        assertThat(login).hasStatus(HttpStatus.FOUND);
        var session = (MockHttpSession) login.getMvcResult().getRequest().getSession(false);
        assertThat(session).isNotNull();

        assertThat(mvc.get().uri("/office/home").session(session)).hasStatusOk();
        assertThat(mvc.get().uri("/api/shipments").session(session)) // Send the same session to both.
                .hasStatus(HttpStatus.UNAUTHORIZED);
    }

    @Test
    void fallbackDeniesUnassignedPathsAndDirectErrorRequests() {
        assertThat(mvc.get().uri("/unmapped")).hasStatus(HttpStatus.FORBIDDEN);
        assertThat(mvc.get().uri("/error")).hasStatus(HttpStatus.FORBIDDEN);
    }

    private static Jwt token(String value, String scope) {
        return Jwt.withTokenValue(value)
                .header("alg", "RS256")
                .claim("sub", "partner-42")
                .claim("scope", scope)
                .build();
    }
}
```

These tests establish what the application does when Spring Security receives a given request. They do not run a reverse proxy or reproduce the servlet container's error dispatch. Before release, send requests through a deployed instance with the actual path rewrites and issuer, and trigger a controlled application error there. Check that error rendering preserves the intended status without exposing internal details.

When a production report says “the API redirects” or “the office sign-in page is forbidden,” start with one question: which chain matched? Only after you answer that should you debug the credential or permission. Fixing the filters in the wrong chain cannot change the result.

**Key points**
- Assert the response contract, including authentication headers and redirect targets.
- Test credential separation in both directions and denial for unassigned paths.
- Verify real tokens, proxy paths, and container dispatches outside the MVC test.
