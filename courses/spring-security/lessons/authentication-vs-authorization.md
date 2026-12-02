# Authentication vs Authorization

Maya can sign in to the expense app and read her own claims. Then she opens the approval queue by typing its URL directly. The page loads, even though the app hides the Approvals link from employees. The server checked that Maya had signed in, but it never checked whether she was allowed to open the queue.

The team gives the queue its own access rule. Now a request with no credentials gets `401 Unauthorized`: the client needs to provide acceptable proof of identity. Maya supplies valid credentials and gets `403 Forbidden`: the server knows who she is, but she lacks permission. Nora, a finance approver, sends the same request with her own credentials and gets `200 OK`.

The three results lead to different fixes. For a `401`, the client checks what credentials it sent. For Maya’s `403`, the team checks whether her account is supposed to have approval access. Adding another sign-in step would not solve her problem, and giving every employee approval access would undo the rule.

We’ll build that distinction into a small Spring Security application, then trace a request from its HTTP header to the decision that either lets it reach a controller or stops it first.

**Authentication establishes who is making a request; authorization decides whether that identity is allowed to perform the requested action.**

## Two Questions, Two Decisions

A *credential* is evidence used to establish an identity, such as a username and password. The client submits the evidence; the server decides whether to trust it. A username in a header, a URL, or a JSON body is just a claim unless the server has a way to verify it.

Spring Security calls the identity represented after authentication the *principal*. In our example, the principal represents Maya or Nora. A *granted authority* is a permission label associated with that identity. We’ll use `claims:read` and `claims:approve`. These are exact strings chosen by the application, not permissions that Spring defines for expense systems.

An authorization rule connects an action to the evidence of permission it requires. For this application, opening the approval queue means sending `GET /approvals`. The rule requires `claims:approve`. The two users can both authenticate, but only one has the required authority.

```mermaid
flowchart TD
    Request["GET /approvals"] --> Identity["Acceptable identity proof?"]
    Identity -->|No| Challenge["401: Send credentials"]
    Identity -->|Yes| Permission["Has claims:approve?"]
    Permission -->|No| Denied["403: Access denied"]
    Permission -->|Yes| Queue["200: Approval queue"]
```
1. `GET /approvals` names the operation the client wants. A valid URL is not proof of identity or permission.
2. `Acceptable identity proof?` asks whether the request establishes a usable identity. If not, `401: Send credentials` tells the client it needs acceptable credentials.
3. Once the server accepts the identity, `Has claims:approve?` checks the authority required for this operation. It does not compare the password again.
4. If the authority is missing, `403: Access denied` stops the request before the queue is read. That is Maya’s result.
5. If the authority is present, the request can reach the controller. With the sample controller, Nora gets `200: Approval queue`.

The status name `Unauthorized` is easy to misread. In this application, `401` means the request could not establish an identity acceptable for a protected operation. A `403` on the queue means the authenticated identity failed its access rule. Don’t turn that into a universal rule that every `403` proves a successful sign-in: other security checks can also return `403`.

Not every operation needs both checks to succeed. A public route can allow a request without an authenticated user. An employee-only route might require nothing more than an authenticated identity. The important part is to choose that rule deliberately. “Any signed-in user” is a valid policy for some routes; it is not the same policy as “only an approver.”

**Key points**
- A credential is evidence for a claimed identity. Successful verification establishes the identity, but does not by itself grant permission.
- An authority is a permission label; an authorization rule decides where it matters.
- On the protected queue in this lesson, missing or invalid credentials yield `401`, while valid credentials without `claims:approve` yield `403`.

## Build the Boundary

Use a Spring Boot 4.2.0 servlet application with `spring-boot-starter-webmvc` and `spring-boot-starter-security`. A *servlet filter* can inspect an HTTP request before Spring MVC selects and calls a controller method. A `SecurityFilterChain` defines the security filters that apply to matching requests. We’ll configure one chain and leave its construction to Spring Security.

The example uses HTTP Basic, in which the client sends a username and password in the `Authorization` header. That header name is easy to confuse with the access decision: in this case its value supplies credentials for **authentication**. Basic encodes the credentials for transport; it does not encrypt them. Use the sample passwords only on your local machine. Real traffic carrying credentials needs HTTPS.

```mermaid
flowchart LR
    Client["HTTP client"] --> Security["Spring Security filters"]
    Security -->|Allowed| Controller["ExpenseController"]
    Security -->|Stopped| Error["401 or 403"]
    Controller --> Result["Expense response"]
```
1. `HTTP client` sends a request to the application and can include Basic credentials in its header.
2. `FilterChainProxy` selects the matching `SecurityFilterChain` and runs its filters. Those filters perform the identity and access checks before the request can reach the controller.
3. An allowed request reaches `ExpenseController`. The controller supplies the `Expense response`; it does not check the password or choose who may enter the queue.
4. A request stopped by these checks produces `401 or 403` instead. The controller does not run on that path.

Start with the application and its two read-only endpoints. The approval queue is sensitive even though opening it does not approve anything: a list of pending claims can disclose information just as an update can change it.

```java
package com.example.expenses;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ExpenseApplication {

    public static void main(String[] args) {
        SpringApplication.run(ExpenseApplication.class, args);
    }
}
```

```java
package com.example.expenses;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ExpenseController {

    @GetMapping("/claims")
    public String claims() {
        return "Claims overview";
    }

    @GetMapping("/approvals")
    public String approvals() {
        return "Approval queue";
    }
}
```

Here is the original mistake as a complete configuration. Its sole authorization rule accepts any authenticated caller without checking route-specific authorities. Other filters, such as CSRF protection, can still reject a request. Keep it as a comparison, not as a second configuration in the running app.

```java
package com.example.expenses;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class SignInOnlySecurity {

    @Bean
    SecurityFilterChain signInOnlyChain(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(rules -> rules
                        .anyRequest().authenticated()) // Maya can open the queue.
                .httpBasic(Customizer.withDefaults())
                .build();
    }
}
```

Use `ExpenseSecurity` as shown for the corrected app. To reproduce the original behavior with Maya and Nora, temporarily replace only the `expenseChain` bean method with `signInOnlyChain` inside `ExpenseSecurity`. Keep its account and password-encoder beans, and do not register `SignInOnlySecurity` separately. The application uses `InMemoryUserDetailsManager` as its local account directory. A `PasswordEncoder` converts a password into a stored representation and checks submitted passwords against it. Here, `BCryptPasswordEncoder` produces a password hash: a value intended for verification rather than for recovering the original password. Hashing the demo passwords at startup does not make it safe to put real passwords in source code.

```java
package com.example.expenses;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class ExpenseSecurity {

    @Bean
    SecurityFilterChain expenseChain(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(rules -> rules
                        .requestMatchers(HttpMethod.GET, "/claims")
                            .hasAuthority("claims:read")
                        .requestMatchers(HttpMethod.GET, "/approvals")
                            .hasAuthority("claims:approve") // Sign-in is not enough.
                        .anyRequest().denyAll())
                .httpBasic(Customizer.withDefaults())
                .build();
    }

    @Bean
    InMemoryUserDetailsManager accounts(PasswordEncoder passwordEncoder) {
        return new InMemoryUserDetailsManager(
                User.withUsername("maya")
                        .password(passwordEncoder.encode("maya-local"))
                        .authorities("claims:read")
                        .build(),
                User.withUsername("nora")
                        .password(passwordEncoder.encode("nora-local"))
                        .authorities("claims:read", "claims:approve")
                        .build());
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return new BCryptPasswordEncoder();
    }
}
```

The rules are evaluated in order; the first match determines the access requirement. The last rule is a *default deny*: a request that matches neither route is denied rather than accepted under a broad sign-in rule. If a developer adds `GET /finance/export` to a controller without updating the security rules, the new handler is not automatically open to all employees. The trade-off is deliberate: adding a route also means deciding who may use it.

The `/claims` handler returns a placeholder, not a list filtered to the caller’s own records. `claims:read` allows entry to a route. It says nothing yet about which database rows the caller may read. Keep those two decisions separate when you replace the placeholder.

**Key points**
- The `Authorization` header can carry authentication credentials; the access rule still makes a separate decision.
- `authenticated()` admits any authenticated caller; `hasAuthority("claims:approve")` requires the named permission.
- Put specific rules before the catch-all, and run only one of the two example configurations.

## Under the Hood

At startup, the `expenseChain` bean method configures an `HttpSecurity` builder. `httpBasic(...)` adds support for reading and verifying Basic credentials. `authorizeHttpRequests(...)` turns your ordered route rules into request matching and authorization decisions. `build()` returns a `DefaultSecurityFilterChain` containing the configured filters. The chain is built at startup, not assembled again for each request.

The two in-memory account records are also created at startup. Each includes a username, an encoded password, and its granted authorities. For this configuration, Spring Security can use a `DaoAuthenticationProvider` with the account directory and password encoder. An authentication *provider* knows how to verify a particular kind of credential. A `ProviderManager` implements the `AuthenticationManager` interface by delegating to suitable providers rather than knowing how every credential type works itself.

At request time, the servlet container calls a `DelegatingFilterProxy`, which forwards to Spring Security’s `FilterChainProxy`. `FilterChainProxy` looks through its security chains and uses the first chain that matches the request. The example has just one. That choice selects the filters to run; it does not decide whether Nora may open the queue. The filters inside the selected chain make the subsequent decisions.

The following sequence follows Nora’s request with valid Basic credentials. It starts once the security chain is selected and leaves out filters that do not determine the outcome shown here.

```mermaid
sequenceDiagram
    participant Chain as Security filter execution
    participant Basic as BasicAuthenticationFilter
    participant Manager as AuthenticationManager
    participant Holder as SecurityContextHolder
    participant Check as AuthorizationFilter
    participant Servlet as Original servlet chain
    participant MVC as Spring MVC
    Chain->>Basic: Invoke Basic filter
    Basic->>Manager: Authenticate submitted token
    Manager-->>Basic: Return authenticated Authentication
    Basic->>Holder: Set context containing the authenticated result
    Basic->>Chain: Continue filter processing
    Chain->>Check: Invoke authorization filter
    Check->>Chain: Continue after access is granted
    Chain->>Servlet: Resume the original servlet chain
    Servlet->>MVC: Invoke DispatcherServlet
    Note over MVC: Write approval queue to the servlet response
    MVC-->>Servlet: Return control
    Servlet-->>Chain: Return control
```
1. The chain invokes `BasicAuthenticationFilter`. The filter reads the header and turns Nora’s submitted username and password into an authentication request.
2. The filter sends that request to the `AuthenticationManager`. `ProviderManager` delegates credential verification to `DaoAuthenticationProvider`.
3. The manager returns an authenticated result after the provider loads Nora’s account and verifies the password. The result carries Nora’s granted authorities, not permissions claimed by the HTTP client.
4. The Basic filter sets a `SecurityContext` containing the result in `SecurityContextHolder`, then continues the chain. Later filters can read the result without verifying the password again.
5. The chain invokes `AuthorizationFilter`. The rule for `GET /approvals` finds `claims:approve` in Nora’s authenticated result and grants access.
6. `AuthorizationFilter` calls `FilterChain.doFilter(...)`. The original servlet chain resumes and reaches `DispatcherServlet`, which dispatches to `ExpenseController.approvals()`.
7. Spring MVC writes the queue to the servlet response. Control then unwinds through the filter calls, allowing surrounding filters to finish and clean up.

There are two distinct uses of the `Authentication` interface in this flow. The object sent to the manager represents **credentials to verify**. For Basic authentication, it is an unauthenticated `UsernamePasswordAuthenticationToken`. The result represents **an identity the manager has accepted**. Treating the first object as if it were already the second would collapse the trust boundary: caller-supplied input would become a trusted identity without verification.

`DaoAuthenticationProvider` uses `UserDetailsService.loadUserByUsername(...)` to look up the account. Here the implementation is `InMemoryUserDetailsManager`, so the lookup does not involve a database query. The provider checks the submitted password against the stored hash through `PasswordEncoder.matches(...)`. It does not decode the hash or compare the submitted password to a plaintext copy. On the successful path, the returned `Authentication` represents the account and its authorities.

A `SecurityContext` holds the current `Authentication`. `SecurityContextHolder` makes that context available to code processing the request. By default, the holder uses a thread-local: a value associated with the current thread. `SecurityContextHolderFilter` makes a context available early in the chain and clears the holder when processing unwinds. Clearing matters because the servlet container can use the same worker thread for another request. That next request must not inherit Nora’s identity merely because it got her worker thread.

For the synchronous request shown here, credential verification, the access check, and controller dispatch all occur on the request thread. Thread-local access avoids passing the identity as an explicit argument through every filter and framework call. The cost is that you cannot assume the value follows work you hand to an arbitrary executor. If later code leaves the request thread, decide explicitly how that work gets the identity or data it needs.

`AuthorizationFilter` consults an `AuthorizationManager` for the access decision. Here, a `RequestMatcherDelegatingAuthorizationManager` pairs request matchers with their corresponding decisions. The matcher for `GET /approvals` selects the authority check. That check examines the trusted `Authentication` for the exact `claims:approve` string. It does not call `UserDetailsService` or hash the password again. The separation lets the same authenticated identity be considered for several different operations without making each policy understand Basic credentials.

The failure paths show where the two questions separate. If the header is missing, the Basic filter continues without establishing an identity. In this configuration, Spring Security’s anonymous support gives later code a representation of an unauthenticated caller; it is not proof of a user’s identity. When the protected route denies that request, `ExceptionTranslationFilter` starts authentication through an `AuthenticationEntryPoint`. For the ordinary Basic requests in this lesson, the result is `401` with a `WWW-Authenticate` challenge. If the client supplied a wrong password, `BasicAuthenticationFilter` instead handles the authentication failure and starts the challenge before route authorization.

For Maya, verification succeeds. `AuthorizationFilter` finds that the approval rule denies access and raises an access-denied exception. `ExceptionTranslationFilter` handles that failure differently because Maya is authenticated: it delegates to an `AccessDeniedHandler`, which returns `403` with the default handling used here. Putting Maya through the authentication entry point would give the client the wrong remedy. There is no missing password to supply.

### See It Yourself

Add this to your local `application.yml` while stepping through the example:

```yaml
logging:
  level:
    org.springframework.security: TRACE
```

Send one request with no credentials, one with Maya’s credentials, and one with Nora’s. Watch which filters run and whether the controller is reached. Set breakpoints in `BasicAuthenticationFilter.doFilterInternal`, `ProviderManager.authenticate`, `AuthorizationFilter.doFilter`, and `ExpenseController.approvals`. For the credentialed requests, inspect the submitted token before authentication and the returned authentication’s authority names afterward. You do not need to log the header, the password, or the stored hash. Remove the trace setting when you are done.

**Key points**
- Startup builds the filter chain, account records, and route rules; requests run through those configured components.
- The authentication manager verifies credentials, and the authorization manager checks the resulting identity against the route policy.
- A bad password stops at authentication; Maya’s valid password takes her as far as the access decision.
- A reused servlet worker thread must not carry one caller’s security context into another request.

## Design for Production Failure

Authentication and authorization fail for different operational reasons. Sign-in can fail because the client sends an old password or because an external account directory is unavailable. Authorization can fail because a permission was removed, a rule no longer matches the intended route, or the code checked an operation but not the object it acts on. Treat those as separate signals. A spike in `403` after a route change calls for a different investigation than a spike in `401` after a credential change.

```mermaid
flowchart TD
    Call["GET /claims/417"] --> Route["May read claims?"]
    Route -->|No| RouteDeny["Deny route access"]
    Route -->|Yes| Record["May read claim 417?"]
    Record -->|No| RecordDeny["Deny record access"]
    Record -->|Yes| Return["Return claim 417"]
```
1. `GET /claims/417` names both an operation and a specific record. This is a proposed production route, not a route configured in the demo.
2. `May read claims?` checks whether the caller may use the claim-reading operation at all. A caller who cannot use it takes the `Deny route access` branch.
3. A caller who passes the route check still faces `May read claim 417?`. That decision uses facts about the record, such as whether the caller owns it.
4. If the caller cannot read that record, `Deny record access` stops the lookup from disclosing it. Permission to read some claims is not permission to read all claims.
5. Only the allowed branch reaches `Return claim 417`, so the response contains data only after both checks have passed.

A *record-level check* binds access to the particular object being requested. If employees can read only their own claims, a query that selects a claim by ID alone is the wrong shape for that operation. These two queries illustrate the difference. The second parameter in the corrected query is bound from the server’s trusted account identity, not from a caller-supplied `owner_id`.

```sql
-- Wrong for an owner-only read: the ID alone selects another user's row.
SELECT id, amount
FROM expense_claim
WHERE id = $1;

-- Right for an owner-only read: bind $2 from the trusted account identity.
SELECT id, amount
FROM expense_claim
WHERE id = $1 AND owner_id = $2;
```

The second query enforces the owner constraint as part of the read. If no row matches both values, the service can return the same not-found response for an absent record and a record the caller cannot see. That is a deliberate disclosure policy. It is not the same decision as the `403` for `/approvals`, where the rejected operation does not name a private record.

Password verification has a different production cost. BCrypt is designed to make password guesses expensive. On fresh requests like the local Basic calls, verifying a password occupies CPU on the thread handling the request. If the application uses a remote account directory, waiting for that directory can also occupy request threads. Enough attempts can delay ordinary traffic even when the endpoint itself does little. For a busy API, do not choose repeated password verification just because the demo configuration is short; choose an authentication mechanism and capacity limits that fit the traffic.

Account verification can also fail because its dependency is unhealthy. An unavailable directory is not evidence that the credentials are wrong, and it certainly is not a reason to treat the caller as signed in. Keep access closed on failure and make the dependency problem visible to operators. Record the route, outcome, and a request identifier that lets you connect logs for one request. Do not record complete `Authorization` headers, passwords, or stored hashes.

**Key points**
- Keep a route-entry check separate from the check for a particular record.
- Bind ownership checks from trusted identity, not from an ID the client claims as its own.
- Budget for the CPU and dependency wait time needed to verify credentials.
- Distinguish authentication failures, access denials, and dependency outages in operational signals.

## What Authentication and Authorization Is NOT

```mermaid
flowchart TD
    Input["Inputs people mistake for proof"] --> Header["Claimed username"]
    Input --> Login["Successful sign-in"]
    Input --> Hidden["Hidden Approvals link"]
    Header --> Verify["Verify credentials"]
    Login --> Policy["Check required authority"]
    Hidden --> Server["Enforce access on the server"]
```
1. `Inputs people mistake for proof` groups three signals that are useful in context but cannot each settle access to a protected operation.
2. `Claimed username` tells you who the client says it is. `Verify credentials` is the work needed before the server trusts that claim.
3. `Successful sign-in` establishes an identity. `Check required authority` is the separate decision about whether that identity may open the queue.
4. `Hidden Approvals link` affects what the interface displays. `Enforce access on the server` protects the route when someone sends the request without using the interface.

### A Username Is Not Proof

A header such as `X-User: nora` is easy to supply. If the application lets clients choose that value and then copies it into a trusted identity, Maya can claim to be Nora without ever demonstrating access to Nora’s credentials. Accepting Basic on a protected route does not mean trusting the username portion of the header; it means verifying the credentials before returning a trusted authentication result.

### Sign-In Is Not a Permission Grant

`anyRequest().authenticated()` is not inherently wrong. It describes an application in which all covered routes really are available to every authenticated user. It is wrong for a queue that employees must not see. Nor does protecting the queue with `claims:read` fix the mistake: both accounts already have that authority. The rule must name the permission that distinguishes this operation from ordinary reading.

### A Hidden Link Is Not Enforcement

Hide the Approvals link if it saves Maya from clicking an action she cannot use. Keep the server-side rule anyway. An old bookmark, a command-line client, or a different frontend does not need the link to issue `GET /approvals`. The security test is whether the direct request is denied, not whether the interface happened to render a button.

**Key points**
- Treat caller-supplied identity as a claim until a trusted verification step succeeds.
- Use sign-in alone only where every authenticated user should have the same access.
- A user interface can guide the caller; the server must enforce the boundary.

## Putting It All Together

Run the app with `ExpenseSecurity`, not `SignInOnlySecurity`, on the default local port `8080`. Use requests that vary one factor at a time. If you test only Nora’s successful call, both the wrong and the corrected configurations can pass. Maya’s successful read followed by her denied queue request is the comparison that proves the access rule is doing work beyond authentication.

```mermaid
flowchart TD
    Run["Run direct HTTP checks"] --> Missing["No credentials: approvals 401"]
    Run --> Wrong["Wrong password: approvals 401"]
    Run --> Read["Maya: claims 200"]
    Run --> Deny["Maya: approvals 403"]
    Run --> Allow["Nora: approvals 200"]
```
1. `Run direct HTTP checks` means sending requests to the server without relying on the application’s navigation.
2. `No credentials: approvals 401` checks that the queue is not public and that a request without identity proof receives an authentication challenge.
3. `Wrong password: approvals 401` checks that naming a real account is not enough to establish its identity.
4. `Maya: claims 200` checks that Maya’s credentials work and that her read authority permits the general claims route.
5. `Maya: approvals 403` keeps the same credentials but changes the operation. The denial isolates the difference to the route’s access policy.
6. `Nora: approvals 200` keeps the same operation but changes the identity. The success confirms that the route is available to an account with the required authority.

```bash
base_url='http://localhost:8080'

# No credentials: expect 401 and a Basic challenge.
curl -i "$base_url/approvals"

# Known username, wrong password: expect 401.
curl -i -u 'maya:wrong-password' "$base_url/approvals"

# Valid credentials and the read authority: expect 200.
curl -i -u 'maya:maya-local' "$base_url/claims"

# Same valid credentials, missing approval authority: expect 403.
curl -i -u 'maya:maya-local' "$base_url/approvals"

# Valid credentials and the approval authority: expect 200.
curl -i -u 'nora:nora-local' "$base_url/approvals"
```

The first response includes the `WWW-Authenticate` header for Basic. Nora’s successful response contains `Approval queue`. Focus on the status, the challenge where applicable, and whether the handler runs; error response bodies are not the contract you are testing here. These commands use disposable local passwords. Do not substitute real credentials into commands you intend to keep in shell history or share.

If Maya gets `200` on `/approvals`, check which configuration is active and whether a broader rule matches before the approval rule. If Maya gets `401` on both endpoints, find out why the application isn’t accepting her credentials before changing any authority. If Nora can read claims but gets `403` on the queue, compare the authority loaded for Nora with the exact string used by the rule. Each symptom points to a different part of the request path.

That is the design habit to keep when you add a route: name the operation, decide what identity evidence is acceptable, and write down which callers may perform it. Test an allowed caller and a denied caller who both present valid credentials. Without that second case, you have shown that sign-in works, not that the permission boundary works.

**Key points**
- Test missing credentials, invalid credentials, valid credentials without permission, and valid credentials with permission.
- Change one input at a time to separate a credential problem from a policy problem.
- Treat protected routes as explicit access decisions, not as a side effect of signing in.
