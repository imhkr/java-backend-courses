# Roles and Authorities

Maya works on the finance team. She needs to open the finance desk and read invoice `INV-1042`. The application checks whether she belongs to Finance before letting her do either. That works until the team adds a button that approves an invoice for payment.

The first version puts approval behind the same Finance check. Now Maya can approve invoices even though reviewing them is her only responsibility. Meanwhile, Ren runs the approval queue but isn't on the finance team. Giving Ren the Finance role would open a desk they don't need.

The team separates the decisions. The finance desk still checks team membership. Reading an invoice and approving one each get a separate grant. Maya keeps her desk and read access. Ren can read and approve invoices without getting access to the desk.

The difference shows up in a support ticket. Instead of asking whether Maya is “in Finance,” you can ask which decision failed, which grant it required, and which grants her sign-in actually carried.

**A string authority is a named grant carried in an `Authentication`. A role is a string authority named by convention to represent a job, duty, or group.**

## Start With the Decision

Authentication establishes who is calling. Authorization decides what that caller can do. A grant is one piece of evidence used in that decision. Spring Security represents a grant with the `GrantedAuthority` interface; for a grant identified by a string, `SimpleGrantedAuthority` is the usual implementation.

Write down the three decisions before picking names. The desk is a staff area and shows no invoice data, so team membership is enough. The invoice endpoint returns a record, so it needs a read permission. The approval endpoint changes a record, so it needs a separate approval permission. A permission here is an authority named for an action rather than a job.

```mermaid
flowchart LR
    A["Maya"] --> B["ROLE_FINANCE"]
    A --> C["invoice:read"]
    B --> D["Finance desk"]
    C --> E["Read invoice"]
```

1. **Maya** signs in with two separate grants: `ROLE_FINANCE` and `invoice:read`. One does not generate the other.
2. `ROLE_FINANCE` satisfies the **Finance desk** check. The desk asks about membership, not invoice permissions.
3. `invoice:read` satisfies the **Read invoice** check. It does not satisfy the approval check, which needs a different string.

Spring Security does not store roles in one collection and permissions in another. Both appear in the authorities carried by the `Authentication` object, which represents the caller and the result of authenticating them. The distinction is in your naming and in how you write the check.

With the default role prefix, `hasRole("FINANCE")` looks for `ROLE_FINANCE`. You could write `hasAuthority("ROLE_FINANCE")` for the same check in this application. The second form uses the complete string. In contrast, `hasAuthority("FINANCE")` asks for the literal string `FINANCE`, which the application does not issue.

The colon in `invoice:read` is a naming choice. Spring does not split it into a resource and an operation. Likewise, `invoice:*` is not a wildcard in an ordinary authority check. If you use these names across applications, agree on their spelling and meaning before you issue them. Renaming an authority is a policy change, not just a code refactor: the issuer and the checker have to agree during deployment.

A role earns its keep when membership is the question or when it makes grants easier to administer. For example, your provisioning system could assign a standard set of permissions to new finance reviewers. That is an explicit rule in provisioning. Merely adding `ROLE_FINANCE` to an `Authentication` does not grant `invoice:read`, and neither grant gives the caller a right to approve.

**Key points**
- Roles and action permissions share the same authority collection.
- With the default prefix, `hasRole("FINANCE")` checks for `ROLE_FINANCE`.
- Use a role for membership and an action authority for a capability you need to grant independently.

## Model the Grants in Code

The example gives Maya the finance role and read permission, Ren read and approval permissions, and Jo only the finance role. Jo is deliberately underprivileged: a user who can open the desk but cannot read an invoice makes it easy to catch a policy that accidentally equates membership with data access.

The application uses HTTP Basic for local testing. A client supplies a username and password in a request header, and Spring validates them against user records kept in memory. Basic does not encrypt the credentials; use it locally for this exercise and never send real credentials over a connection without TLS.

```mermaid
flowchart LR
    A["Demo user records"] --> B["In-memory user store"]
    B --> C["Authenticated caller"]
    C --> D["Route checks"]
    D --> E["Invoice controller"]
```

1. **Demo user records** combine each fixed username with an encoded password and an explicit list of grants.
2. The **In-memory user store** holds those records and supplies one when Spring looks up the username.
3. After a successful password check, the **Authenticated caller** carries grants from that record into the **Route checks**.
4. The **Route checks** compare the request with the policy. Only an allowed request reaches the **Invoice controller** to read or update a record.

Use this `pom.xml`. The MVC test starter supplies the test framework and MVC test support; `spring-security-test` supplies request helpers for credentials and write-request protection.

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
    <artifactId>invoice-authorization</artifactId>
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
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-security-test</artifactId>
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

Put each public Java type in its own file. The entry point is `InvoiceApplication.java`.

```java
package com.example.invoice;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InvoiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(InvoiceApplication.class, args);
    }
}
```

Put the demo password bindings in `src/main/resources/application.yml`. They read local values from the environment rather than committing them to the application.

```yaml
demo:
  users:
    maya-password: "${MAYA_PASSWORD}"
    ren-password: "${REN_PASSWORD}"
    jo-password: "${JO_PASSWORD}"
```

`InvoiceSecurity.java` keeps the policy and the demo assignments together so you can compare them. The request rules use both an HTTP method and a path. That means a permission to read a record is not a permission to write to it, even when the two operations live under the same URL prefix.

```java
package com.example.invoice;

import jakarta.servlet.DispatcherType;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(InvoiceSecurity.DemoPasswords.class)
public class InvoiceSecurity {

    @Bean
    SecurityFilterChain invoiceRequests(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(rules -> rules
                .dispatcherTypeMatchers(DispatcherType.ERROR).permitAll()
                .requestMatchers(HttpMethod.GET, "/finance/desk")
                    .hasRole("FINANCE")
                .requestMatchers(HttpMethod.GET, "/api/invoices/{invoiceId}")
                    .hasAuthority("invoice:read")
                .requestMatchers(HttpMethod.POST, "/api/invoices/{invoiceId}/approval")
                    .hasAuthority("invoice:approve")
                .anyRequest().denyAll());
        http.httpBasic(Customizer.withDefaults());
        return http.build();
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    @Bean
    InMemoryUserDetailsManager invoiceUsers(
            DemoPasswords passwords, PasswordEncoder encoder) {
        return new InMemoryUserDetailsManager(
                User.withUsername("maya")
                        .password(encoder.encode(passwords.mayaPassword()))
                        .authorities("ROLE_FINANCE", "invoice:read") // Set both grants together.
                        .build(),
                User.withUsername("ren")
                        .password(encoder.encode(passwords.renPassword()))
                        .authorities("invoice:read", "invoice:approve")
                        .build(),
                User.withUsername("jo")
                        .password(encoder.encode(passwords.joPassword()))
                        .roles("FINANCE") // Store ROLE_FINANCE.
                        .build());
    }

    @ConfigurationProperties("demo.users")
    public record DemoPasswords(String mayaPassword, String renPassword, String joPassword) {
    }
}
```

An `ERROR` dispatch is an internal pass the servlet container can use to render an error. Permitting it lets the container render a rejection without subjecting the error renderer to the fallback rule. An ordinary client request to `/error` is not an `ERROR` dispatch and still hits `denyAll`.

The example also leaves cross-site request forgery (CSRF) protection enabled. By default, Spring Security requires a valid CSRF token for methods other than `GET`, `HEAD`, `TRACE`, and `OPTIONS`. A browser can still be tricked into sending a POST with credentials it already uses, but the server rejects the POST if its token is missing or invalid. The tests supply a valid token when they want to isolate the approval check. A write without a token can fail before Spring gets to the authority rule.

`InvoiceController.java` gives the rules something real to protect. It starts with one open invoice, changes its status on approval, and resets on restart. A concurrent map lets request threads share the demo state. It is not a substitute for a database transaction or a business rule about which invoices can be approved.

```java
package com.example.invoice;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class InvoiceController {

    private final InvoiceLedger ledger;

    public InvoiceController(InvoiceLedger ledger) {
        this.ledger = ledger;
    }

    @GetMapping("/finance/desk")
    public Map<String, String> desk() {
        return Map.of("desk", "finance");
    }

    @GetMapping("/api/invoices/{invoiceId}")
    public InvoiceView read(@PathVariable("invoiceId") String invoiceId) {
        return new InvoiceView(invoiceId, ledger.status(invoiceId));
    }

    @PostMapping("/api/invoices/{invoiceId}/approval")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void approve(@PathVariable("invoiceId") String invoiceId) {
        ledger.approve(invoiceId);
    }

    public record InvoiceView(String invoiceId, String status) {
    }
}

@Component
class InvoiceLedger {

    private final ConcurrentMap<String, String> statuses =
            new ConcurrentHashMap<>(Map.of("INV-1042", "OPEN"));

    String status(String invoiceId) {
        String status = statuses.get(invoiceId);
        if (status == null) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        return status;
    }

    void approve(String invoiceId) {
        if (statuses.replace(invoiceId, "APPROVED") == null) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
    }
}
```

**Key points**
- Use `roles` with an unprefixed role name or `authorities` with complete strings.
- Protect reads and writes independently, even when they share a URL prefix.
- A valid CSRF token and the authority to approve are separate requirements.

## Under the Hood

Follow Jo's `GET /api/invoices/INV-1042` with a correct password. Authentication succeeds, but the request gets `403 Forbidden`. To see why, separate what Spring builds at startup from what it reads on the request thread.

### Startup: Build the Policy Once

Spring invokes the `invoiceRequests` bean method while building the application context. The calls inside `authorizeHttpRequests` describe a policy; they do not inspect a current user. `AuthorizeHttpRequestsConfigurer` assembles request matchers and their authorization managers. A request matcher answers whether a rule applies to the current request. An authorization manager answers whether the request covered by that rule is allowed.

The rules become an ordered list of matcher-to-manager entries in a `RequestMatcherDelegatingAuthorizationManager`. Spring installs that manager in an `AuthorizationFilter`. The rule for reading an invoice has an `AuthorityAuthorizationManager` configured with the required string `invoice:read`. It has no reference to Jo or the invoice ledger. The same manager instance can evaluate requests from many callers.

`http.build()` returns a `SecurityFilterChain`, which pairs a chain-level request matcher with an ordered list of filters. There are two levels of matching: first Spring selects a filter chain; later the authorization filter selects a rule within that chain. Building the matchers and managers once keeps configuration work out of the request path.

### Request Time: Authenticate, Match, Compare

```mermaid
sequenceDiagram
    participant C as Chain
    participant B as Basic
    participant A as Auth filter
    participant R as Rules
    participant G as Grant check
    C->>B: Dispatch via selected chain
    Note over B: Authenticate Jo
    B->>A: Continue via remaining filters
    A->>R: Authorize with caller supplier
    R->>G: Evaluate first matching rule
    Note over G: Read Jo grants
    G-->>R: Deny
    R-->>A: Return denied decision
    Note over A: Throw access denial
```

1. **Chain** is `FilterChainProxy`. The servlet container reaches it through `DelegatingFilterProxy`. It selects the first matching `SecurityFilterChain` and runs its filters in order. The arrow to **Basic** represents that chain traversal; other filters run along the way.
2. **Basic** is `BasicAuthenticationFilter`. On this fresh request it takes the submitted credentials to the `AuthenticationManager`. In this app, `ProviderManager` delegates to `DaoAuthenticationProvider`, which loads Jo's `UserDetails` from `InMemoryUserDetailsManager` and verifies the password through the `PasswordEncoder`. On success the filter puts the resulting `Authentication` into the `SecurityContext`, the holder for the current caller's security information.
3. **Basic** continues the filter chain, which eventually reaches **Auth filter**, the `AuthorizationFilter`. Earlier filters are still on the call stack. By default in a servlet app, `SecurityContextHolder` makes the context available through thread-local storage on the processing thread.
4. **Auth filter** calls **Rules**, the `RequestMatcherDelegatingAuthorizationManager`, with the request and a supplier that can retrieve the current `Authentication`. The supplier delays reading the caller until a selected rule needs it. A rule that simply denies all requests has no reason to inspect the caller's grants.
5. **Rules** walks the entries in order. The desk matcher does not match this URL. The invoice `GET` matcher does, so **Rules** passes a `RequestAuthorizationContext` to **Grant check**, the `AuthorityAuthorizationManager` for reading invoices. It stops at that first match; later rules cannot add permissions or veto the decision.
6. **Grant check** uses the supplier to get Jo's `Authentication`. It compares the required string with the names returned by `GrantedAuthority.getAuthority()` on the grants carried by that object. There is no hierarchy configured in this example. `ROLE_FINANCE` is present and `invoice:read` is absent, so **Grant check** returns a denial to **Rules**. It does not reload Jo's record.
7. **Rules** returns the denial to **Auth filter**, which throws an access denial instead of continuing to the controller. `ExceptionTranslationFilter`, earlier in the chain, handles the downstream exception. Because Jo authenticated successfully, the default access-denied handler returns `403`.

An allowed request takes the same path as far as the decision. With Ren's credentials, the authority check finds `invoice:read`, so `AuthorizationFilter` continues the chain and Spring MVC invokes the controller. The controller can now look up `INV-1042`; no ledger lookup was needed to reach the authorization decision.

On the same `GET` with no credentials, the anonymous authentication support represents the caller without granting invoice access. When authorization denies the request, `ExceptionTranslationFilter` starts authentication instead. For a plain HTTP Basic client that means `401 Unauthorized` with a Basic challenge. At the end of the request, Spring Security clears the thread-local context so a reused server thread does not carry the previous caller into the next request.

### See It Yourself

Add this `logging` entry to `application.yml` locally. The filter-chain logger shows requests entering security, and the matcher manager's trace logging helps you see which authorization manager is selected.

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: DEBUG
    org.springframework.security.web.access.intercept.RequestMatcherDelegatingAuthorizationManager: TRACE
```

Set a breakpoint in `RequestMatcherDelegatingAuthorizationManager.authorize`. Send the invoice `GET` as Jo and then as Ren. Watch the same matcher win both times. Step into the selected manager and compare the authorities on the two `Authentication` objects. Finally, set a breakpoint in `InvoiceController.read`: only Ren's request gets there. That isolates the difference to the grant rather than the URL, the password check, or the ledger.

**Key points**
- Startup builds the filter chain and its ordered matcher-to-manager list.
- A request rule evaluates the grants the current `Authentication` already carries.
- The first matching rule decides; a deny result prevents the controller from running.

## Production Pitfalls

### Accidentally Replace Grants

The `User` builder makes `roles` and `authorities` look like two independent setters. They both set the same collection. This example compiles and can produce a user who signs in successfully but loses desk access.

```java
package com.example.invoice;

import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetails;

final class ReplacedGrantExample {

    static UserDetails wrong(String encodedPassword) {
        return User.withUsername("maya")
                .password(encodedPassword)
                .roles("FINANCE")
                .authorities("invoice:read") // Replaces ROLE_FINANCE.
                .build();
    }

    static UserDetails right(String encodedPassword) {
        return User.withUsername("maya")
                .password(encodedPassword)
                .authorities("ROLE_FINANCE", "invoice:read") // Set the complete collection.
                .build();
    }
}
```

The wrong method produces a `UserDetails` with `invoice:read` but not `ROLE_FINANCE`. Changing the order does not fix it; it just changes which grant is lost. Use one call with the full list when mixing roles and permissions. Apply the same discipline when importing grants from another system: decide at that boundary which incoming names become roles and which remain literal action authorities.

### Confuse Either With Both

The demo intentionally allows Ren to approve without belonging to Finance. Now suppose the business changes the policy: an approver must both belong to Finance and hold approval permission. An either-or check would keep Ren eligible and make Jo eligible too. Both outcomes violate the new policy.

```java
package com.example.invoice;

import org.springframework.security.authorization.AuthorityAuthorizationManager;
import org.springframework.security.authorization.AuthorizationManager;
import org.springframework.security.authorization.AuthorizationManagers;
import org.springframework.security.web.access.intercept.RequestAuthorizationContext;

final class ApprovalRuleVariants {

    static AuthorizationManager<RequestAuthorizationContext> wrong() {
        return AuthorizationManagers.anyOf( // Either grant is enough.
                AuthorityAuthorizationManager.<RequestAuthorizationContext>hasRole("FINANCE"),
                AuthorityAuthorizationManager.<RequestAuthorizationContext>hasAuthority(
                        "invoice:approve"));
    }

    static AuthorizationManager<RequestAuthorizationContext> right() {
        return AuthorizationManagers.allOf( // Both grants are required.
                AuthorityAuthorizationManager.<RequestAuthorizationContext>hasRole("FINANCE"),
                AuthorityAuthorizationManager.<RequestAuthorizationContext>hasAuthority(
                        "invoice:approve"));
    }
}
```

For that changed policy, replace the approval matcher's `hasAuthority` call with `.access(ApprovalRuleVariants.right())`. Do not add a second matcher for the same method and path: the first match would still decide. Before deploying the new rule, provision at least one intended approver with both grants. None of the three demo users has both, so an otherwise correct policy change would stop the approval queue.

### Treat Old Grants as Current Grants

A session is server-side state that can survive across requests. In an application that saves an `Authentication` in a session, removing a grant from the identity database does not rewrite the object already saved in that session. The change is visible at the rule only after the caller's effective grants are refreshed.

```mermaid
flowchart LR
    A["Authentication created"] --> B["Grant removed at source"]
    B --> C["Reuse existing authentication"]
    B --> D["Build new authentication"]
    C --> E["Old grant remains"]
    D --> F["Current grants applied"]
```

1. **Authentication created** captures grants at sign-in. Later, **Grant removed at source** changes the authoritative record, not the copy held by the session.
2. If the next request follows **Reuse existing authentication**, **Old grant remains** because the check reads the saved object.
3. If the next request follows **Build new authentication** and reads the updated source, **Current grants applied** means the removed grant is absent from the new object.

Decide how soon a removal must take effect. If approval access must stop immediately, waiting for the session to expire is not enough. You need a way to invalidate the affected sessions or to check current authorization data for the sensitive operation. The latter adds a runtime dependency. Decide what happens when that dependency is unavailable; a payment write should not proceed on the assumption that an unavailable check would have passed.

Under load, distinguish the cost of verifying credentials from the cost of comparing grants. A fresh Basic authentication pays for password verification. A database-backed identity store can also consume a connection while looking up the user. The authority check in this lesson does neither. Adding a lookup to every grant check might appear to fix freshness, but it also puts the identity store on the critical path of every covered request. Measure the two paths separately before changing either.

**Key points**
- `roles` and `authorities` on the `User` builder replace the same collection.
- Use `allOf` when policy requires both grants; two matching route entries do not combine.
- A grant removal needs an explicit freshness or invalidation strategy.

## What Roles and Authorities Are NOT

Consider a production approval service with customers in different organizations. Passing the route-level authority check gets the request to the application code. It does not settle every decision that code has to make. The demo implements the route check and a simple write; a production design needs the additional checks shown here.

```mermaid
flowchart LR
    C["Client request"] --> R["Action grant"]
    R --> S["Invoice scope"]
    S --> T["Invoice state"]
    T --> W["Approval recorded"]
```

1. **Client request** means a caller submits an approval request. The server must evaluate it regardless of which screen, if any, sent it.
2. **Action grant** asks whether the caller can approve invoices at all. If the caller lacks `invoice:approve`, the request stops at the route.
3. **Invoice scope** asks whether the caller can act on this specific invoice, for example because it belongs to their organization. If that check fails, no change is recorded.
4. **Invoice state** asks whether the requested change is valid now, for example whether the invoice is still open.
5. **Approval recorded** is the write that follows only after the applicable checks pass. The write must preserve the state rule if two requests arrive together.

### Not a Screen-Visibility Rule

Hide the Approve button when Maya cannot use it. That makes the interface clearer, but it does not enforce the policy. The route still needs to reject the request independently. Conversely, letting Jo enter the finance desk does not mean the desk can include invoice data: any server path that returns that data needs the appropriate check.

### Not Ownership of Every Invoice

`invoice:approve` describes an operation, not a relationship between Ren and every invoice in the database. If Ren is allowed to approve only North invoices, then a South invoice must still be out of scope. The route rule in this lesson cannot make that distinction. It sees the same permission requirement for both invoice IDs.

Avoid issuing a role per invoice to close that gap. A caller with access to thousands of records would carry thousands of identifiers, and moving one invoice could require refreshing several users' grants. Keep stable action names in the caller's authority collection and evaluate record-specific relationships using the data that owns them.

### Not a Business-State Transition

Even a caller who may approve `INV-1042` might be trying to approve a cancelled invoice. That is a rule about the record, not the caller. Two allowed requests can also arrive together. If the application checks that the invoice is open and later writes approval without protecting that check, both requests can act on the same earlier state. Enforce the state condition as part of the write rather than treating authorization as proof the write is valid.

**Key points**
- Screen visibility is a usability choice, not a server-side authorization control.
- An action authority does not define which individual records are in scope.
- Authorization does not replace checking the current record state when you write.

## Putting It All Together

Test the decisions that distinguish roles from permissions. A test where an administrator can do everything is a weak test: it can pass even if you accidentally change an approval rule to “any signed-in user.” The useful cases are the callers who have one relevant grant but lack another.

```mermaid
flowchart LR
    A["MVC security tests"] --> B["Jo opens the desk"]
    A --> C["Jo cannot read invoices"]
    A --> D["Maya cannot approve"]
    A --> E["Ren can approve"]
```

1. **MVC security tests** send requests through Spring MVC and the security filters without starting a listening server.
2. **Jo opens the desk** proves the finance role is sufficient for a route that asks about membership.
3. **Jo cannot read invoices** proves the same role is not a read permission.
4. **Maya cannot approve** uses valid credentials and a valid CSRF token to show that read permission is not approval permission.
5. **Ren can approve** uses valid credentials and a valid CSRF token to prove that approval, under the original policy, does not require the finance role.

Put this test in `src/test/java/com/example/invoice/InvoiceAuthorizationTest.java`. The `httpBasic` helper sets the request header; it does not install a pre-authenticated user. That matters here because the test should exercise the grants loaded from `InvoiceSecurity`, not duplicate them in test fixtures. The `csrf` helper supplies a token so the approval decision can be tested independently.

```java
package com.example.invoice;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.HttpStatus;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.httpBasic;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

@SpringBootTest(properties = {
        "demo.users.maya-password=maya-test-only",
        "demo.users.ren-password=ren-test-only",
        "demo.users.jo-password=jo-test-only"
})
@AutoConfigureMockMvc
class InvoiceAuthorizationTest {

    private static final String DESK = "/finance/desk";
    private static final String INVOICE = "/api/invoices/INV-1042";
    private static final String APPROVAL = INVOICE + "/approval";

    private final MockMvcTester mvc;

    @Autowired
    InvoiceAuthorizationTest(MockMvc mockMvc) {
        this.mvc = MockMvcTester.create(mockMvc);
    }

    @Test
    void deskMembershipAndInvoiceReadAreIndependent() {
        assertThat(mvc.perform(get(DESK).with(httpBasic("jo", "jo-test-only"))))
                .hasStatus(HttpStatus.OK);
        assertThat(mvc.perform(get(INVOICE).with(httpBasic("jo", "jo-test-only"))))
                .hasStatus(HttpStatus.FORBIDDEN);
        assertThat(mvc.perform(get(DESK).with(httpBasic("ren", "ren-test-only"))))
                .hasStatus(HttpStatus.FORBIDDEN);
        assertThat(mvc.perform(get(INVOICE).with(httpBasic("ren", "ren-test-only"))))
                .hasStatus(HttpStatus.OK);
    }

    @Test
    void readingDoesNotGrantApproval() {
        assertThat(mvc.perform(post(APPROVAL)
                .with(httpBasic("maya", "maya-test-only"))
                .with(csrf())))
                .hasStatus(HttpStatus.FORBIDDEN);
    }

    @Test
    void approvalDoesNotRequireFinanceMembership() {
        assertThat(mvc.perform(post(APPROVAL)
                .with(httpBasic("ren", "ren-test-only"))
                .with(csrf())))
                .hasStatus(HttpStatus.NO_CONTENT);
    }

    @Test
    void missingCredentialsAndMissingCsrfFailAtDifferentChecks() {
        assertThat(mvc.perform(get(INVOICE)))
                .hasStatus(HttpStatus.UNAUTHORIZED);
        assertThat(mvc.perform(post(APPROVAL)
                .with(httpBasic("ren", "ren-test-only"))))
                .hasStatus(HttpStatus.FORBIDDEN);
    }
}
```

Run the tests, then start the application if you want to watch the request path in the debugger. The test properties are separate from the passwords used by the running application.

```bash
mvn test

export MAYA_PASSWORD='maya-local-only'
export REN_PASSWORD='ren-local-only'
export JO_PASSWORD='jo-local-only'
mvn spring-boot:run
```

In a second terminal, try the two Jo requests and the anonymous request. The commands with `--user jo` prompt for Jo's local password. Expect `200`, `403`, and `401`, in that order.

```bash
curl -i --user jo http://localhost:8080/finance/desk
curl -i --user jo http://localhost:8080/api/invoices/INV-1042
curl -i http://localhost:8080/api/invoices/INV-1042
```

When an unexpected denial reaches you in production, identify the check that returned it before changing anybody's grants. On a write, rule out a rejected CSRF token first. Then find the first matching request rule, note the exact value it requires, and compare that value with the caller's current authority collection. If the account record looks correct but the collection differs, follow the grant back to where the `Authentication` was created. That is a better starting point than granting a broader role just to make the ticket go away.

**Key points**
- Test allowed and denied callers whose grants differ in exactly the way the policy cares about.
- Use real credential authentication in at least one test of the application's grant assignments.
- Diagnose a denial by identifying the failing check, the required grant, and the caller's actual grants.
