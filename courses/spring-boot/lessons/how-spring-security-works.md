# How Spring Security Works

Your invoice service has two routes. `GET /status` tells a caller the process is up. `GET /api/invoices/42` returns a customer invoice. At first, both routes work from a terminal without a username or password. That's fine for `/status`, but not for the invoice.

You could check credentials inside the invoice controller. That would protect one method, but the next developer who adds an invoice export would have to remember the same check. And a valid password still wouldn't answer whether the caller should see invoices.

Instead, you put both decisions before the controller. A caller without credentials gets `401 Unauthorized`. A support user who proves their identity but lacks invoice access gets `403 Forbidden`. A reader with `invoice:read` reaches the controller and gets the invoice.

The controller is now free to answer a different question: does invoice `42` exist? When a request fails, you can tell whether to investigate the credentials, the access rule, or the invoice lookup.

**Spring Security is the framework that verifies callers and enforces access rules, using a chain of filters in a Spring MVC application to decide which HTTP requests can reach application code.**

## The Request Before MVC

*Authentication* establishes who is making the request. The caller supplies evidence, called *credentials*, such as a username and password. A successful check produces an identity, called a *principal*, and a set of permissions that Spring Security calls *granted authorities*. In this lesson, `reader` is a username and `invoice:read` is an authority.

*Authorization* decides whether that identity can perform the requested action. The support user can authenticate with a valid password without gaining `invoice:read`. Conversely, `/status` doesn't require an identity at all. Keeping these decisions separate lets you change who can read invoices without changing how callers sign in.

In a servlet application, a *filter* is code that can act before the next filter or application handler runs. It can continue the request, stop it by writing a response, or do cleanup when control returns. Spring MVC's `DispatcherServlet` is the handler that finds and invokes a controller. The security filters run before that controller lookup on the initial request.

```mermaid
flowchart LR
    Client["Client"] --> Filters["Security filters"]
    Filters --> Decision{"Continue the request?"}
    Decision -->|"Yes"| Controller["Invoice controller"]
    Decision -->|"No"| Response["Security response"]
```
1. The Client sends an invoice request, with or without credentials, to the Security filters.
2. The Security filters verify any credentials they handle and evaluate the request's access rule. Continue the request? represents the outcome of those checks.
3. On Yes, Spring MVC can invoke the Invoice controller. The controller decides what invoice data to return.
4. On No, a filter stops the request and writes a Security response, such as a `401` challenge or a `403` denial. The Invoice controller does not run.

A `SecurityFilterChain` pairs a *request matcher*, a predicate that selects requests, with an ordered list of filters. Selecting a chain and selecting a permission rule are different decisions. The former determines which filters run; the latter happens inside a selected chain. This service uses one chain for every request, then applies different rules to `/status` and `/api/invoices/*`.

That distinction explains a surprise: `permitAll()` allows a request at the authorization step. It doesn't remove earlier filters. A client can call `/status` without credentials, but if it supplies a bad password, the authentication filter can reject the call before the public rule is evaluated.

**Key points**
- Authentication establishes identity; authorization decides what that identity may do.
- A security filter can return a response before MVC looks for a controller.
- `permitAll()` is an authorization rule, not a way to bypass the filter chain.

## Build the Invoice API

Use HTTP Basic for this local example. The client sends a username and password in the `Authorization` header, Base64-encoded. Base64 is not encryption. The sample binds to loopback for practice; outside that setting, don't send Basic credentials over plaintext HTTP.

The service is *stateless* with respect to authentication: it does not recover an authenticated user from an HTTP session on the next request. The caller sends credentials again each time it needs an identity. This makes it easy to observe which checks happen on each call.

Create a Maven project with this `pom.xml`. The servlet web starter provides Spring MVC and embedded Tomcat. The security starter adds Spring Security and lets Boot configure the servlet integration. The test starter supports the full-context MVC test at the end of the lesson.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>invoice-security</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-security</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Put the application classes in `src/main/java/com/example/invoices`. The controller has one sample invoice. It returns `404 Not Found` for any other ID, but only if the request gets as far as the controller.

```java
package com.example.invoices;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InvoiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(InvoiceApplication.class, args);
    }
}
```

```java
package com.example.invoices;

import java.util.Map;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InvoiceController {

    @GetMapping("/status")
    public Map<String, String> status() {
        return Map.of("status", "up");
    }

    @GetMapping("/api/invoices/{invoiceId}")
    public ResponseEntity<Invoice> invoice(@PathVariable("invoiceId") long invoiceId) {
        if (invoiceId != 42L) {
            return ResponseEntity.notFound().build();
        }
        return ResponseEntity.ok(new Invoice(42L, "USD", 12_500L));
    }

    public record Invoice(long id, String currency, long totalMinorUnits) {}
}
```

Read the policy top to bottom: the first matching rule wins. An *error dispatch* occurs when the servlet container sends a request that has already failed to an error handler. Permit that dispatch so error rendering can proceed. A new client request to `/error` is not an error dispatch and does not get that permission.

```java
package com.example.invoices;

import jakarta.servlet.DispatcherType;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class InvoiceSecurity {

    @Bean
    SecurityFilterChain invoiceSecurityFilterChain(HttpSecurity http) throws Exception {
        return http
                .sessionManagement(session -> session
                        .sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .authorizeHttpRequests(rules -> rules
                        .dispatcherTypeMatchers(DispatcherType.ERROR).permitAll()
                        .requestMatchers(HttpMethod.GET, "/status").permitAll() // Publish only this GET.
                        .requestMatchers(HttpMethod.GET, "/api/invoices/*").hasAuthority("invoice:read")
                        .anyRequest().denyAll())
                .httpBasic(Customizer.withDefaults())
                .build();
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return new BCryptPasswordEncoder();
    }
}
```

```mermaid
flowchart TD
    Request["Request"] --> Error{"Error dispatch?"}
    Error -->|"Yes"| Render["Permit error rendering"]
    Error -->|"No"| Status{"GET status?"}
    Status -->|"Yes"| Public["Permit status"]
    Status -->|"No"| Invoice{"GET one invoice?"}
    Invoice -->|"Yes"| Authority["Require invoice:read"]
    Invoice -->|"No"| Deny["Deny the request"]
```
1. The Request enters the authorization rules and first reaches Error dispatch?
2. A Yes at Error dispatch? leads to Permit error rendering, letting the container's error handler respond. A No continues to GET status?
3. A Yes at GET status? leads to Permit status without requiring an identity. A No continues to GET one invoice?
4. A Yes at GET one invoice? leads to Require invoice:read. That check grants access only when the caller has the named authority. A No leads to Deny the request, the fallback for anything not explicitly allowed.

For the example accounts, `UserDetailsService` is the interface for looking up a user by username. `InMemoryUserDetailsManager` keeps the two users in the running process. A `PasswordEncoder` converts a password into a stored hash and checks a submitted password against that hash. The service hashes the two demo passwords when it builds the user store; it doesn't store the raw passwords in the user records.

```java
package com.example.invoices;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;

@Configuration(proxyBeanMethods = false)
public class DemoAccounts {

    private final PasswordEncoder encoder;
    private final String readerPassword;
    private final String supportPassword;

    public DemoAccounts(
            PasswordEncoder encoder,
            @Value("${demo.accounts.reader-password}") String readerPassword,
            @Value("${demo.accounts.support-password}") String supportPassword) {
        this.encoder = encoder;
        this.readerPassword = readerPassword;
        this.supportPassword = supportPassword;
    }

    @Bean
    UserDetailsService demoUsers() {
        return new InMemoryUserDetailsManager(
                User.withUsername("reader")
                        .password(encoder.encode(readerPassword))
                        .authorities("invoice:read")
                        .build(),
                User.withUsername("support")
                        .password(encoder.encode(supportPassword))
                        .authorities("invoice:triage")
                        .build());
    }
}
```

Place this configuration in `src/main/resources/application.yml`. The environment variables provide throwaway local passwords; the file contains no password values. These accounts are for observing the request flow, not a design for managing employee credentials.

```yaml
server:
  address: 127.0.0.1

demo:
  accounts:
    reader-password: "${DEMO_READER_PASSWORD}"
    support-password: "${DEMO_SUPPORT_PASSWORD}"
```

**Key points**
- Write a narrow public rule and finish with an explicit fallback.
- Give the demo users different authorities so you can observe authentication succeeding while authorization fails.
- Stateless authentication does not reuse a session identity on the next request.

## Under the Hood

### What Starts Once

Boot registers a `DelegatingFilterProxy` with the servlet container. The name is literal: it's a servlet filter that delegates to a Spring bean, in this case `springSecurityFilterChain`. Boot can register the filter by name without constructing your policy in a Tomcat callback. The policy is built in the Spring application context, where the chain and its dependencies are managed as beans.

Your `SecurityFilterChain` bean replaces Boot's default web access rules, not the servlet integration. `HttpSecurity.build()` produces a `DefaultSecurityFilterChain` containing a request matcher and the ordered filters for your configuration. The `WebSecurityConfiguration` infrastructure assembles the chains into a `FilterChainProxy`, the target reached through `DelegatingFilterProxy`. The filters and their order are built at startup; Spring doesn't rebuild them for each request.

At request time, `FilterChainProxy` applies the servlet request firewall. The default `StrictHttpFirewall` checks request shape before chain selection; this is distinct from checking credentials. The proxy then walks its ordered chains and uses only the first match. It does not merge matching chains. With no chain-level restriction in this sample, the one chain matches every request passed to it.

### What Runs for Each Request

Follow a `GET /api/invoices/42` with valid Basic credentials for `reader`. The diagram groups the servlet filters into Filters so you can see the main call order. Auth performs the credential check; Rules makes the authorization decision.

```mermaid
sequenceDiagram
    participant Proxy as Proxy
    participant Filters as Filters
    participant Auth as Auth
    participant Rules as Rules
    participant MVC as MVC
    Proxy->>Filters: Enter the matching chain
    Filters->>Filters: Install deferred context
    Filters->>Auth: Check Basic credentials
    Auth-->>Filters: Return identity and authorities
    Filters->>Rules: Check request and identity
    Rules-->>Filters: Grant access
    Filters->>MVC: Continue to controller
    MVC-->>Filters: Return invoice response
    Filters-->>Proxy: Clear context and return
```
1. Proxy is `FilterChainProxy`. It selects the matching chain and enters Filters with the request and response.
2. Filters starts the identity lifecycle. `SecurityContextHolderFilter` asks a `SecurityContextRepository` for a deferred context and installs it in `SecurityContextHolder`. Deferred means it can resolve the context when another filter needs it rather than reading it unconditionally.
3. Filters reaches `BasicAuthenticationFilter`, which converts the Basic header into a `UsernamePasswordAuthenticationToken` carrying the submitted username and password. It passes that unverified token to Auth.
4. Auth uses `ProviderManager` to dispatch the token to an authentication provider. For this configuration, `DaoAuthenticationProvider` loads the user through `UserDetailsService` and checks the password with `PasswordEncoder.matches`. It returns a verified `Authentication` with the user's authorities. Filters installs it in the current security context.
5. Filters reaches `AuthorizationFilter`, which gives Rules the request and a supplier for the current `Authentication`. The supplier lets a rule such as `permitAll()` decide without fetching the identity.
6. Rules selects the first matching rule and checks `invoice:read`. Because `reader` has the authority, Rules grants access and Filters continues.
7. Filters hands off to MVC. `DispatcherServlet` resolves the route to `InvoiceController.invoice`.
8. MVC writes the invoice response and returns control to Filters, the same filters that called it on the way in.
9. Filters unwinds. `SecurityContextHolderFilter` clears the holder in a `finally` block and control returns to Proxy. Cleanup also runs if downstream processing throws.

There are two useful data structures here. The filter proxy holds an ordered list of chains. Within the authorization stage, `RequestMatcherDelegatingAuthorizationManager` holds ordered matcher-to-rule entries. An entry can match on the HTTP method and path without knowing whether MVC has a controller for that combination. The ordering you write in the configuration is what makes the first matching rule decisive.

The identity, unlike the filter list, belongs to the current execution. A `SecurityContext` holds an `Authentication`, and the default `SecurityContextHolder` strategy binds the context to the current thread using a `ThreadLocal`. On the ordinary synchronous servlet path, the checks and controller execute on the same request thread. The holder must be cleared because a container can reuse that thread for an unrelated caller. In this stateless configuration, the next request doesn't recover the previous identity from an HTTP session.

### Where Denials Turn Into Responses

If there is no Basic header, `BasicAuthenticationFilter` continues without authenticating anyone. `AnonymousAuthenticationFilter` makes a placeholder authentication available when no identity has been established. That placeholder is useful to the framework, but it's not evidence that the caller supplied valid credentials.

`ExceptionTranslationFilter` runs before `AuthorizationFilter` and calls the rest of the chain. That call order matters: it lets the translation filter catch an access-denied exception from downstream. For the anonymous invoice request, it uses an `AuthenticationEntryPoint`, which starts authentication by returning `401` in this Basic setup. An ordinary command-line request also gets the `WWW-Authenticate` challenge that tells the client which scheme to use.

For `support` with the correct password, the provider succeeds, but the invoice rule denies access. `ExceptionTranslationFilter` uses an `AccessDeniedHandler`, which returns `403` in this case. A wrong Basic password takes a different path: `BasicAuthenticationFilter` handles its own authentication failure and starts the challenge without reaching the authorization rule.

### See It Yourself

Temporarily merge this fragment into `application.yml` and restart. Trace logging lets you see which filters are invoked and in what order. Keep it local and turn it off when you're done.

```yaml
logging:
  level:
    org.springframework.security: TRACE
```

Set breakpoints in `FilterChainProxy#doFilterInternal`, `BasicAuthenticationFilter#doFilterInternal`, and `AuthorizationFilter#doFilter`. Call the invoice route first without credentials, then as `support`, then as `reader`. The first call reaches the authorization filter without a verified identity, the second has an identity without the required authority, and only the third reaches `InvoiceController.invoice`. If you see an additional error dispatch in the logs, distinguish it from the initial invoice request.

**Key points**
- Startup builds the chain matchers, filter lists, and rules; requests supply the credentials and identity.
- The proxy selects one chain, and the authorization manager applies one matching rule.
- Credential failure and permission failure take different paths to an HTTP response.
- The security context is cleared when the filter call returns.

## Production Concerns and Pitfalls

### A Broad Rule Can Hide a Narrow Rule

Suppose you mean to make one status endpoint public, but allow all `GET` requests under `/api` instead. Nothing about the invoice rule below fixes that choice. A matching `permitAll()` wins before Spring considers the more specific invoice rule. The rest of the security filters still run, but an anonymous invoice request is now allowed by the policy.

```java
package com.example.invoices;

import org.springframework.http.HttpMethod;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;

final class WrongInvoiceRules {

    static void apply(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(rules -> rules
                .requestMatchers(HttpMethod.GET, "/api/**").permitAll() // Matches invoices first.
                .requestMatchers(HttpMethod.GET, "/api/invoices/*").hasAuthority("invoice:read")
                .anyRequest().denyAll());
    }
}
```

The correct version is `InvoiceSecurity`: permit exactly `GET /status` for an ordinary client request, require `invoice:read` on invoice GETs, and deny untargeted requests. Specificity is a choice you make when writing the rules; the framework doesn't reorder them for you. Test the no-credentials path as well as the happy path. A success-only test would pass with either policy.

### A Worker Thread Is Not the Request Thread

Suppose you want to record who read invoice `42` without holding the HTTP response open for the audit sink. An `Executor` hands work to another thread in a typical worker pool. No new servlet request goes through the filter chain on that worker, so looking up the current request's identity there is the wrong contract.

```mermaid
flowchart LR
    Request["Authorized request thread"] --> Capture["Capture actor and invoice ID"]
    Capture --> Worker["Audit worker"]
    Worker --> Sink["Audit sink"]
```
1. The Authorized request thread has a verified caller. It uses Capture actor and invoice ID before submitting the work.
2. Capture actor and invoice ID creates a small event and gives it to the Audit worker, which does not need to look up a servlet security context.
3. The Audit worker sends the event to the Audit sink. The event records who read the invoice; it does not grant the worker permission to read another one.

The wrong implementation reads `SecurityContextHolder` inside the submitted task. It may appear to work in a test where the executor runs tasks inline, then fail when a real worker sees no authentication.

```java
package com.example.invoices;

import java.util.concurrent.Executor;
import java.util.function.Consumer;

import org.springframework.security.core.context.SecurityContextHolder;

public final class WrongInvoiceAudit {

    private final Executor executor;
    private final Consumer<InvoiceReadAudit.ReadEvent> sink;

    public WrongInvoiceAudit(Executor executor, Consumer<InvoiceReadAudit.ReadEvent> sink) {
        this.executor = executor;
        this.sink = sink;
    }

    public void invoiceRead(long invoiceId) {
        executor.execute(() -> {
            var authentication = SecurityContextHolder.getContext().getAuthentication(); // Worker context.
            sink.accept(new InvoiceReadAudit.ReadEvent(authentication.getName(), invoiceId));
        });
    }
}
```

For an audit event, capture just the name and invoice ID at the call site, after access and lookup succeed. Don't pass credentials or an entire mutable context when the worker needs neither. If the event is required for compliance, a task queued only in memory is not a durable audit trail; it can disappear when the process stops.

```java
package com.example.invoices;

import java.util.concurrent.Executor;
import java.util.function.Consumer;

import org.springframework.security.core.Authentication;

public final class InvoiceReadAudit {

    private final Executor executor;
    private final Consumer<ReadEvent> sink;

    public InvoiceReadAudit(Executor executor, Consumer<ReadEvent> sink) {
        this.executor = executor;
        this.sink = sink;
    }

    public void invoiceRead(Authentication caller, long invoiceId) {
        ReadEvent event = new ReadEvent(caller.getName(), invoiceId); // Capture before handing off.
        executor.execute(() -> sink.accept(event));
    }

    public record ReadEvent(String actor, long invoiceId) {}
}
```

### Password Checks Compete With Application Work

BCrypt is deliberately expensive. In this configuration, each request with Basic credentials can trigger a password check before a controller runs. That cost applies to a stream of unsuccessful sign-ins as well as normal traffic. Under load, the service can spend its CPU checking passwords while authorized invoice requests wait. More request threads don't create more CPU.

Don't choose stateless Basic for a high-volume public API just because this example is small. Apply rate limits before expensive checks, and measure authentication time separately from controller time. If the in-memory user store becomes a remote store, include its lookup time and failures in that measurement. Keep client-facing failures generic, but make rejected credentials and a failing user store distinguishable in internal signals. Never put `Authorization` headers in logs.

**Key points**
- A later rule cannot undo an earlier match; test anonymous access to protected routes.
- Pass explicit audit facts to workers instead of reading the request's thread-local identity there.
- Budget for credential verification before controller work, especially under failed-login traffic.

## What Spring Security Is NOT

```mermaid
flowchart LR
    Rule["Invoice route rule"] -->|"If granted"| Routing["MVC route lookup"]
    Routing -->|"With a handler"| Scope["Invoice ownership check"]
    Browser["Browser write with credentials"] --> Check["CSRF check"]
```
1. The Invoice route rule decides whether the URL and caller are allowed. If granted, the request can proceed to MVC route lookup.
2. MVC route lookup finds a handler. With a handler, a real invoice service still needs an Invoice ownership check before returning account-specific data.
3. A Browser write with credentials presents a different question: could another site have caused the browser to send it? The CSRF check is a separate filter check, not a decision made by route lookup or invoice ownership.

### Not an MVC Route Finder

A security matcher examines a request, not the set of controllers. In the sample, a reader can request `/api/invoices/43`, pass authorization, and get a `404` from the invoice controller. The same URL requested anonymously gets a `401` before the controller can say whether the ID exists. An unmatched URL can also be denied by `anyRequest().denyAll()` before MVC has a chance to produce a route-level `404`.

### Not an Invoice Ownership Rule

`invoice:read` allows a caller to use an invoice endpoint. It doesn't establish which account owns invoice `42`. In a service with several customer accounts, derive the allowed account from the verified identity and scope the lookup to that account. Don't accept an arbitrary client-supplied account ID as proof of access. For example, this is the body of a parameterized PostgreSQL query for such a lookup:

```sql
SELECT id, currency, total_minor_units
FROM invoices
WHERE id = $1
  AND account_id = $2; -- Bind the account from the caller's verified scope.
```

This makes an out-of-scope invoice and a missing invoice both produce no row for that caller. It also puts the account restriction in the query that retrieves the data, rather than relying on a later step to discard a record that should not have been loaded.

### Not a Substitute for Browser Request Protection

Cross-site request forgery, or *CSRF*, is when another site causes a browser to send a request using credentials the browser attaches for the user. Authentication can succeed in that situation; the question is whether the user intended the action. If a browser can send credentials automatically, removing the server-side login session doesn't remove that risk.

The sample leaves CSRF protection enabled. The demonstrated GETs retrieve data and don't need a CSRF token. For a state-changing request that requires a token, `CsrfFilter` can reject a missing or invalid token before the invoice authorization rule runs. A `403` alone is therefore not proof that the caller authenticated and failed an authority check.

**Key points**
- Security can reject a URL before MVC determines whether it has a handler.
- A route authority doesn't establish ownership of a particular invoice.
- Browser request protection and permission checks answer different questions.

## Putting It All Together

Check the boundary with the same invoice URL and three different callers. Keeping the URL fixed makes the effect of credentials and authorities visible. Then change only the invoice ID to show that a request can pass security and still find no data.

```mermaid
flowchart TD
    Call["GET invoice 42"] --> Identity{"Verified identity?"}
    Identity -->|"No"| Challenge["401 challenge"]
    Identity -->|"Yes"| Permission{"Has invoice:read?"}
    Permission -->|"No"| Forbidden["403 denial"]
    Permission -->|"Yes"| Found["200 with invoice"]
```
1. GET invoice 42 enters the filters. Verified identity? asks whether the caller has proved an identity for this request.
2. No verified identity leads to 401 challenge so the caller can supply valid credentials. A verified identity continues to Has invoice:read?
3. No authority leads to 403 denial. With the authority, the controller runs and finds the fixture, producing 200 with invoice.

From Bash, enter two throwaway passwords and start the service on loopback:

```bash
read -r -s -p 'Reader demo password: ' DEMO_READER_PASSWORD
printf '\n'
read -r -s -p 'Support demo password: ' DEMO_SUPPORT_PASSWORD
printf '\n'
export DEMO_READER_PASSWORD DEMO_SUPPORT_PASSWORD
mvn spring-boot:run
```

In another terminal, run the following calls. When you pass a username without a password, `curl` prompts for the password instead of requiring it in the command line.

```bash
base=http://127.0.0.1:8080

curl -i "$base/status"                           # 200: public status
curl -i "$base/api/invoices/42"                  # 401: no credentials
curl -i --user support "$base/api/invoices/42"   # 403: wrong authority
curl -i --user reader "$base/api/invoices/42"    # 200: permitted
curl -i --user reader "$base/api/invoices/43"    # 404: permitted, no invoice
```

Capture that contract in a test at `src/test/java/com/example/invoices/InvoiceSecurityTest.java`. `MockMvcTester` makes requests through Spring MVC and the configured filters without opening a listening socket. Send real Basic headers with test-only credentials so the test exercises the configured password check, not just a prebuilt identity.

```java
package com.example.invoices;

import java.nio.charset.StandardCharsets;
import java.util.Base64;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.HttpHeaders;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(properties = {
        "demo.accounts.reader-password=reader-test-only",
        "demo.accounts.support-password=support-test-only"
})
@AutoConfigureMockMvc
class InvoiceSecurityTest {

    private final MockMvcTester mvc;

    @Autowired
    InvoiceSecurityTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void statusIsPublicButSuppliedCredentialsAreStillChecked() {
        assertThat(mvc.get().uri("/status")).hasStatusOk();
        assertThat(mvc.get().uri("/status")
                .header(HttpHeaders.AUTHORIZATION, basic("reader", "incorrect")))
                .hasStatus(401);
    }

    @Test
    void invoiceReadRequiresBothIdentityAndAuthority() {
        assertThat(mvc.get().uri("/api/invoices/42")).hasStatus(401);
        assertThat(mvc.get().uri("/api/invoices/42")
                .header(HttpHeaders.AUTHORIZATION, basic("support", "support-test-only")))
                .hasStatus(403);
        assertThat(mvc.get().uri("/api/invoices/42")
                .header(HttpHeaders.AUTHORIZATION, basic("reader", "reader-test-only")))
                .hasStatusOk();
        assertThat(mvc.get().uri("/api/invoices/43")
                .header(HttpHeaders.AUTHORIZATION, basic("reader", "reader-test-only")))
                .hasStatus(404);
    }

    private static String basic(String username, String password) {
        byte[] credentials = (username + ":" + password).getBytes(StandardCharsets.UTF_8);
        return "Basic " + Base64.getEncoder().encodeToString(credentials);
    }
}
```

Run the test with `mvn test`. If the anonymous invoice assertion changes from `401` to `200`, look at which authorization rule matched first. If `reader` gets `401`, inspect the header and credential check before changing authorities. If the request reaches `InvoiceController.invoice` and returns `404`, the security rules did their job; investigate the lookup instead.

**Key points**
- Test absent credentials, valid credentials without permission, and valid credentials with permission against the same URL.
- Keep tests that pass through the real filter chain; controller-only tests cannot detect a public security rule.
- Diagnose failures in order: credential check, access rule, then application lookup.
