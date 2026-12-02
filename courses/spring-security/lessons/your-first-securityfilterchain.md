# Your First SecurityFilterChain

You’re building a library service. The front desk needs to check whether it’s open without signing in. Staff need a separate endpoint that shows how many holds are waiting. Both endpoints work in your first Spring Boot app, but anyone who can reach the app can read the staff count.

You add Spring Security to the project. Now the staff count is protected, but the front desk display can’t read the hours either. You’ve traded an accidental opening for an accidental lockout. Neither behavior expresses what the library actually needs.

The fix starts with two questions. Authentication asks, “Who is making this request?” Authorization asks, “May they do this?” The hours endpoint doesn’t require an answer to the first question. The staff endpoint needs both an authenticated identity and the `STAFF` permission.

By the end of this lesson, `GET /library/hours` will work without credentials, and `GET /library/holds` will require the staff role. Every other request that reaches request authorization will be denied unless you add a rule for it. Earlier filters can still finish a request; for example, the default logout filter handles `POST /logout` with a valid CSRF token before authorization. The holds examples show how to distinguish missing credentials from a missing role.

**A `SecurityFilterChain` pairs a request matcher that selects requests with an ordered list of security filters that process them before the application handles them.**

## Decide What Is Allowed

A servlet filter is code that can inspect an HTTP request, pass it along, or finish the response without invoking your controller. Spring Security uses several such filters because reading credentials, deciding access, and handling a denial are different jobs. The `SecurityFilterChain` bean you write tells Spring which filters and rules belong together. A bean is an object managed by Spring’s application context.

For this app, one chain covers all requests. Inside it, a request matcher is a predicate: it answers yes or no for some property of a request, such as its HTTP method and path. Use two method-and-path matches and a final fallback. The first matching authorization rule wins.

```mermaid
flowchart TD
    A["Incoming request"] --> B{"GET /library/hours?"}
    B -->|"Yes"| C["Allow without signing in"]
    B -->|"No"| D{"GET /library/holds?"}
    D -->|"Yes"| E["Require STAFF"]
    D -->|"No"| F["Deny by default"]
```
1. **Incoming request** reaches the authorization rules after earlier filters have had a chance to process it.
2. **GET /library/hours?** checks both the HTTP method and path. A match goes to **Allow without signing in**.
3. A request that doesn’t match hours reaches **GET /library/holds?**. A match goes to **Require STAFF**.
4. Anything that matches neither rule goes to **Deny by default**. Adding a controller later does not automatically expose it.

`STAFF` is a role: a name for a permission assigned to a group of users. In this example, Spring represents that role as an authority, a string attached to the authenticated identity. The authority string is `ROLE_STAFF`. The expression `hasRole("STAFF")` checks for that string, and `roles("STAFF")` creates it on a demo user. Write the `ROLE_` prefix only when you work with the full authority string.

Notice what the rules don’t say. They don’t grant all reads just because the requests use `GET`, and they don’t grant everything under `/library` just because two paths there are familiar. Method-and-path rules keep the public surface small. Their cost is that a new route, or a new method on an existing route, needs an explicit policy decision.

**Key points**
- Authentication identifies the caller; authorization decides whether that caller may proceed.
- The chain selects requests for security processing; rules inside the chain decide access.
- Put specific method-and-path rules before the fallback, and deny requests you haven’t reviewed.

## Build and Run the Library Service

Use the `spring-boot-starter-webmvc` and `spring-boot-starter-security` dependencies in a Spring Boot 4.2.0 project with Java 25. Put the following three Java files in the `com.example.library` package. Keeping the application, controller, and configuration in the same package lets Spring Boot’s default component scan discover them.

```java
package com.example.library;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class LibraryApplication {

    public static void main(String[] args) {
        SpringApplication.run(LibraryApplication.class, args);
    }
}
```

The controller returns plain text to keep the HTTP examples easy to read. It does not check passwords or roles. The request rules, not a conditional inside `holdCount`, determine whether Spring MVC gets to invoke that method.

```java
package com.example.library;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class LibraryController {

    @GetMapping("/library/hours")
    public String hours() {
        return "Open 09:00–17:00";
    }

    @GetMapping("/library/holds")
    public String holdCount() {
        return "12 holds waiting";
    }
}
```

The example uses HTTP Basic, a scheme in which the client sends a username and password in the `Authorization` header with each request it wants to authenticate. The credentials are encoded, not encrypted. The plaintext HTTP commands in this lesson are for local use only; use HTTPS for Basic credentials outside that setting.

```java
package com.example.library;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class LibrarySecurityConfiguration {

    @Bean
    SecurityFilterChain librarySecurity(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers(HttpMethod.GET, "/library/hours").permitAll()
                        .requestMatchers(HttpMethod.GET, "/library/holds").hasRole("STAFF")
                        .anyRequest().denyAll()) // Unreviewed requests stay closed.
                .httpBasic(Customizer.withDefaults())
                .build();
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    @Bean
    UserDetailsService libraryUsers(PasswordEncoder passwordEncoder) {
        UserDetails staff = User.withUsername("staff")
                .password(passwordEncoder.encode("local-staff-password"))
                .roles("STAFF")
                .build();
        UserDetails reader = User.withUsername("reader")
                .password(passwordEncoder.encode("local-reader-password"))
                .roles("READER")
                .build();
        return new InMemoryUserDetailsManager(staff, reader);
    }
}
```

`HttpSecurity` is a builder for the chain. The lambda passed to `authorizeHttpRequests` configures the access decisions. The call to `httpBasic` enables credential processing and the challenge that asks clients for Basic credentials. The `PasswordEncoder` converts each demo password into a stored representation that Spring can verify later. The `UserDetailsService` supplies the two account records from memory. The literals make the exercise repeatable; they are not deployment credentials.

Run `mvn spring-boot:run` from the Maven project, then make these requests from another terminal. Use a client that isn’t already sending credentials when you check the anonymous case. Anonymous means no caller has been authenticated for the request.

```mermaid
flowchart LR
    A["No credentials, hours"] --> B["200 OK"]
    C["No credentials, holds"] --> D["401 Unauthorized"]
    E["Reader credentials, holds"] --> F["403 Forbidden"]
    G["Staff credentials, holds"] --> H["200 OK with hold count"]
```
1. **No credentials, hours** returns **200 OK** because the request matches a public rule.
2. **No credentials, holds** returns **401 Unauthorized** because the caller must authenticate. The response advertises the Basic scheme in `WWW-Authenticate`.
3. **Reader credentials, holds** returns **403 Forbidden** because authentication succeeds but the caller has no `ROLE_STAFF` authority.
4. **Staff credentials, holds** returns **200 OK with hold count** because the caller authenticates and has the required authority.

```bash
curl -i http://localhost:8080/library/hours
curl -i http://localhost:8080/library/holds
curl -i -u reader:local-reader-password http://localhost:8080/library/holds
curl -i -u staff:local-staff-password http://localhost:8080/library/holds
```

For a separate check, send a staff username with a wrong password. Expect `401`, not `403`. The caller never reaches the point where the staff authority can satisfy the rule. That distinction is useful when a client says, “My access stopped working”: start by checking whether the identity was accepted.

**Key points**
- The controller serves data; the security configuration decides who can reach it.
- `httpBasic` selects how the example authenticates callers; `authorizeHttpRequests` selects what they may do.
- In the holds GET checks, `401` means authentication is missing or failed, and `403` means the authenticated reader lacks the required role. Other checks, such as CSRF protection, can return `403` before authentication runs.

## Under the Hood

### What Spring builds at startup

With Spring Security on the classpath, Spring Boot enables servlet security support for this application. Providing `librarySecurity` replaces Boot’s default web security rules, not the infrastructure that connects security to the web server. The `UserDetailsService` bean also supplies the account source in place of Boot’s generated default account.

When Spring invokes `librarySecurity`, `HttpSecurity` holds the configuration being assembled. The calls to `requestMatchers` associate request predicates with authorization decisions. The hours rule is unconditional, the holds rule checks an authority, and the last rule is unconditional denial. These are built into a `RequestMatcherDelegatingAuthorizationManager`, which keeps the mappings in declaration order. That ordering matters: Spring doesn’t look for a more specific rule once a match is found.

The builder also collects filters. For example, HTTP Basic contributes `BasicAuthenticationFilter`, request authorization contributes `AuthorizationFilter`, and `ExceptionTranslationFilter` sits before authorization so it can catch security exceptions thrown farther down the chain. At `build()`, Spring arranges the filters in its security filter order and creates a `DefaultSecurityFilterChain`. Your lambda is not evaluated again for each request. The chain holds a matcher for the chain itself and the ordered filter list. Because you haven’t restricted the chain’s matcher, this chain matches every request presented to it.

Spring Security’s `WebSecurityConfiguration` exposes a `CompositeFilterChainProxy` as `springSecurityFilterChain`. It runs `ServletRequestPathFilter` before delegating to the inner `FilterChainProxy` that selects a chain. The `librarySecurity` bean defines one selectable `SecurityFilterChain`; it is not the servlet filter entry point. Spring Boot registers a `DelegatingFilterProxy` with the servlet container to invoke `springSecurityFilterChain`.

### What runs on a request

Consider the curl request with valid staff credentials. The diagram groups a few collaborators under short names so you can follow one trip through the application. The calls run on the thread handling this servlet request; they don’t start a worker per filter.

```mermaid
sequenceDiagram
    participant Entry as Entry
    participant Bridge as springSecurityFilterChain
    participant Chain as Chain
    participant Basic as Basic
    participant Rules as Rules
    participant MVC as MVC
    Entry->>Bridge: Delegate request
    Bridge->>Chain: Continue after ServletRequestPathFilter
    Chain->>Basic: Run selected filters
    Basic->>Rules: Continue with identity
    Rules->>MVC: Continue after allow
    MVC-->>Rules: Return after writing the hold count
    Rules-->>Basic: Unwind through intervening filters
    Basic-->>Chain: Return through the selected filters
    Chain-->>Bridge: Return from the selecting proxy
    Bridge-->>Entry: Return to the container filter entry
```
1. **Entry** is the container’s filter entry through `DelegatingFilterProxy`. It calls **springSecurityFilterChain**, whose composite runs `ServletRequestPathFilter` and then invokes **Chain**, the inner `FilterChainProxy`.
2. **Chain** finds the first matching `SecurityFilterChain` and runs its filters in order. Among them is **Basic**, `BasicAuthenticationFilter`. Other filters still run; the diagram omits ones that don’t decide this successful request.
3. **Basic** processes the credentials and makes the authenticated identity available. It continues the filter chain toward **Rules**, with the intervening filters running normally. That arrow does not mean Basic calls the authorization manager directly.
4. **Rules** is `AuthorizationFilter` and the authorization manager it calls. The holds rule finds `ROLE_STAFF` and permits the request to continue. When the security filters are done, the servlet chain reaches **MVC**, Spring MVC’s `DispatcherServlet`.
5. **MVC** invokes `LibraryController.holdCount` and writes the result to the response. The calls unwind back to **Entry**; the response passes back through the filter stack rather than bypassing it.

Here is what the middle of the diagram leaves out. `BasicAuthenticationFilter` reads and decodes the Basic header, then passes an authentication request to an `AuthenticationManager`. In this configuration, the chain’s `ProviderManager` passes the authentication request to its global parent `ProviderManager`, which invokes `DaoAuthenticationProvider`. The provider reads the account from the `UserDetailsService` and uses the `PasswordEncoder` to compare the supplied password with the stored encoding. It returns an authenticated object with the account’s authorities, not a password that the controller has to inspect.

The identity becomes available through a `SecurityContext`, a holder for the current authentication. On this synchronous request, the default `SecurityContextHolder` strategy associates the context with the current thread. The security infrastructure clears the thread’s context when processing exits. Servlet threads can be reused: the next caller must not inherit the identity of the previous caller.

Next, `AuthorizationFilter` presents the request and a supplier of the current authentication to the authorization manager. A supplier gives the manager a way to ask for the identity only if it needs it. `RequestMatcherDelegatingAuthorizationManager` tests its ordered list of mappings. The holds request skips the hours match, matches the holds rule, and retrieves the authentication to check the authority. For `permitAll`, the decision itself does not need the identity. That does not stop earlier authentication filters from examining credentials if a client sends them.

A denial takes a different return path. `AuthorizationFilter` throws an access-denied exception rather than continuing to MVC. Because `ExceptionTranslationFilter` called down the chain, it can catch that exception on the way back. For an anonymous caller trying the holds endpoint, it starts authentication through an `AuthenticationEntryPoint`, which in this case sends a Basic challenge and `401`. For an authenticated reader, it delegates to an `AccessDeniedHandler`, which sends `403`. Invalid Basic credentials take an earlier exit: `BasicAuthenticationFilter` handles its authentication failure without reaching the authorization rule.

### See It Yourself

Temporarily add this to `src/main/resources/application.yml`, restart, and repeat the four curl requests. Don’t leave trace logging enabled as ordinary production logging: it adds work on the request path and produces more security detail than routine operations need.

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
```

Use the trace to see the chain selection and filter invocation order. For the policy decision itself, put a debugger breakpoint in `RequestMatcherDelegatingAuthorizationManager.authorize`. Compare a credential-free hours request with the staff holds request. The first selects the public rule without needing to retrieve a caller for that decision. The second selects the role rule and needs an authenticated identity with authorities.

**Key points**
- Startup builds the chain and its ordered authorization mappings; requests reuse them.
- `DelegatingFilterProxy` bridges the servlet container to Spring’s `FilterChainProxy`.
- Authentication establishes the identity before authorization checks it.
- For the holds denials shown here, `ExceptionTranslationFilter` handles the exception from `AuthorizationFilter` before MVC runs, using the authentication entry point or the access-denied handler.

## Make the Rules Safe to Change

### Don’t let a broad rule hide a specific one

A developer adds a public catalog and decides to make all library reads public. They put that new rule above the old staff rule. The application starts normally, and the staff request still returns `200`. So does the anonymous request. Testing only the happy path misses the regression.

The next two blocks are alternatives to `LibrarySecurityConfiguration`, not extra active configurations. To try either one, keep the `passwordEncoder` and `libraryUsers` beans from the original configuration and remove its `librarySecurity` bean. Loading competing catch-all chains is not a way to compare rule order.

```java
package com.example.library;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class BroadLibraryRules {

    @Bean
    SecurityFilterChain broadLibrarySecurity(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers(HttpMethod.GET, "/library/**").permitAll() // Shadows holds.
                        .requestMatchers(HttpMethod.GET, "/library/holds").hasRole("STAFF")
                        .anyRequest().denyAll())
                .httpBasic(Customizer.withDefaults())
                .build();
    }
}
```

```mermaid
flowchart TD
    A["Anonymous GET /library/holds"] --> B["First rule matches GET /library/**"]
    B --> C["permitAll wins"]
    C --> E["Controller returns hold count"]
```
1. **Anonymous GET /library/holds** reaches authorization without an authenticated caller.
2. **First rule matches GET /library/\*\*** means the broad rule matches both the method and path, so **permitAll wins**.
3. **Controller returns hold count** because the public rule allows the request onward. The staff rule is never evaluated for this request.
4. For any request that misses the wildcard rule, the narrower holds rule also misses, so `denyAll()` applies.

A safer change is to list the public reads explicitly. The catalog path below is an example of a reviewed access decision; these snippets do not add a catalog controller. An authorization allow means the request can continue, not that a matching controller exists.

```java
package com.example.library;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class ExplicitLibraryRules {

    @Bean
    SecurityFilterChain explicitLibrarySecurity(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers(HttpMethod.GET, "/library/holds").hasRole("STAFF")
                        .requestMatchers(HttpMethod.GET, "/library/hours", "/library/catalog")
                        .permitAll() // Only these two reads are public.
                        .anyRequest().denyAll())
                .httpBasic(Customizer.withDefaults())
                .build();
    }
}
```

Keeping the staff rule first would protect that one route even with a later wildcard, but the wildcard would still expose other reads added under `/library`. Choose the exact list when new endpoints need review. A broad rule is reasonable only when you intend the entire matched surface, including future routes, to inherit the same policy.

### Budget for repeated authentication

These demo accounts use a password encoder whose verification cost is deliberate: checking a guess should take more work than comparing two strings. That cost is desirable for password storage, but a client that sends Basic credentials on every fresh request can make the server perform verification repeatedly. Under load, slow responses may come from credential checks even if the controller returns a constant. Measure the secured endpoint with the actual client behavior; timing `holdCount` alone cannot reveal that cost.

Don’t copy the in-memory account source or fixed passwords into a deployed service. An in-memory user store belongs in exercises and controlled tests, not in a service that needs account changes and revocation across replicas. If a front-desk display is calling the public endpoint, have it omit credentials entirely. If staff traffic is frequent, choose an authentication design that does not require verifying a human password on every fresh request. Don’t reduce the cost of password verification just to make a benchmark pass.

**Key points**
- A broad earlier rule can make a specific later rule unreachable without a startup error.
- Test denied requests as well as successful ones, especially after changing a public matcher.
- Measure the full secured request path; a fast controller can sit behind expensive authentication.

## What a SecurityFilterChain Is NOT

```mermaid
flowchart LR
    A["SecurityFilterChain supplies a matcher and ordered filters"] --> B["FilterChainProxy selects the chain and invokes its filters"]
    B --> C["Public rule still runs filters"]
    B --> D["Authentication supplies identity"]
    B --> E["Request rule leaves record checks open"]
```
1. **SecurityFilterChain** supplies a matcher and an ordered filter list.
2. **FilterChainProxy** uses the matcher to select a chain and invokes the selected filters.
3. **Public rule still runs filters** means a public authorization decision doesn’t remove the request from the selected chain.
4. **Authentication supplies identity** means a configured mechanism, not the chain definition by itself, establishes who the caller is.
5. **Request rule leaves record checks open** means a path-level allow does not decide which individual records the caller may read.

### Not a way to bypass security filters

`permitAll()` tells the authorization manager to allow a matching request. It does not instruct `FilterChainProxy` to skip the chain. For example, the public hours endpoint can still receive headers written by Spring Security. A malformed or invalid Basic credential can also fail before the hours rule runs. To check the intended public behavior, call it without credentials.

### Not an account store or a login screen

The chain configures how credentials are handled; it doesn’t contain the accounts. In this lesson the in-memory user service stores the account records, and HTTP Basic gives a client an HTTP challenge, not an HTML login form. Changing how users are stored and changing how clients present credentials are separate decisions. You don’t need to rewrite the hours and holds rules solely because one of those decisions changes.

### Not permission to read every record

`hasRole("STAFF")` grants entry to the holds endpoint. It says nothing about which branch’s holds a particular staff member may view. If the endpoint later accepts a library branch ID, that ID is input, not proof of access. You need a separate check where the application knows both the caller and the record being requested. In this lesson, the response is a single fixed count, so there is no branch-specific decision to make.

**Key points**
- Public authorization and bypassing security filters are different things.
- A chain uses authentication components; it is not an account store.
- Path authorization is an entry check, not a substitute for record-level access decisions.

## Putting It All Together

Start with the original `LibrarySecurityConfiguration` as the only chain. Your contract is small enough to fit in five requests: public with no credentials, protected with no credentials, protected with the wrong role, protected with the right role, and an unlisted path even with the right role. Keep that contract when you replace curl checks with automated tests. The negative cases catch policy mistakes a successful staff call cannot detect.

```mermaid
flowchart TD
    A["Run library access checks"] --> B["Hours without credentials: 200"]
    A --> C["Holds without credentials: 401"]
    A --> D["Holds as reader: 403"]
    A --> E["Holds as staff: 200"]
    A --> F["Unlisted path as staff: 403"]
```
1. **Run library access checks** against the running application with only the intended chain configured.
2. **Hours without credentials: 200** proves the front desk can make its real request without a password.
3. **Holds without credentials: 401** proves the service challenges an unauthenticated caller.
4. **Holds as reader: 403** proves a valid account is not enough.
5. **Holds as staff: 200** proves the intended account can still do the job.
6. **Unlisted path as staff: 403** proves the fallback is closed even for a user with the staff role. The initial request is denied before MVC can decide whether a controller exists.

Add this check to the four earlier commands. `-o /dev/null` discards the response body, and `-w` prints the response status so the test is about the access decision, not error-page formatting.

```bash
curl -sS -o /dev/null -w '%{http_code}\n' \
  -u staff:local-staff-password \
  http://localhost:8080/library/unlisted
```

When an access check fails, work in request order. Confirm the method and path the client actually sent. Check whether the expected chain ran. Then distinguish a rejected credential from a valid identity that lacks the required authority. Finally, inspect the first matching authorization rule. That sequence helps you fix the policy or the client instead of opening a protected route just to make a failing call return `200`.

**Key points**
- Keep one catch-all chain for this app and put the intended policy in explicit rules.
- Verify anonymous, wrong-role, right-role, and fallback behavior before shipping a rule change.
- Diagnose failures in request order: chain selection, authentication, first matching authorization rule.
