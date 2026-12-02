# Method Security

A billing API checks that callers are signed in before letting them change a billing email. Alice signs in and changes the email for `acct-100`, her own account. Then she sends the same request with `acct-200` in the URL. The sign-in check still passes, even though `acct-200` belongs to Bob.

The missing check is authorization: deciding whether an identified caller can perform a particular action. This decision needs more than the URL pattern. It needs the caller’s permissions and the account ID passed to the operation.

The team first puts that check in the HTTP controller. Months later, an internal support endpoint calls the same billing service and forgets to repeat it. The operation now has two entry points and only one ownership check.

The team moves the rule to the service. Both endpoints now call through a Spring proxy, an object that stands in front of the service and checks the caller before forwarding the invocation. Anonymous requests still fail at the HTTP boundary; signed-in callers without access also fail at the operation boundary.

**Method security is authorization at a Spring-managed method boundary, where Spring Security can use the current caller, the method arguments, and, for a check after invocation, the return value to decide whether to allow access.**

## Put the Rule Where the Operation Lives

The rule for this lesson is precise: to change an account’s billing email, a caller needs both the `billing:write` authority and ownership of the target account. An authority is a named permission attached to a caller’s identity. Ownership is a separate fact about a particular account; giving Alice `billing:write` does not give her write access to everyone’s billing details.

Spring Security represents the current caller as an `Authentication`. It contains the caller’s identity and authorities. In this example, `Authentication.getName()` returns the username, which the account store also uses as the owner key. In a real system, use a stable identity such as an issuer-qualified subject or an internal user ID. A username or email address that can be reassigned is a poor ownership key.

```mermaid
flowchart LR
    HTTP["HTTP request"] --> SignedIn["Sign-in check"]
    SignedIn --> Proxy["Billing service proxy"]
    Proxy --> Rule["Write permission and ownership"]
    Rule -->|allowed| Change["Change billing email"]
    Rule -->|denied| Denied["No change"]
```

1. The **HTTP request** carries the account ID and proposed email to the application.
2. The **Sign-in check** requires an identified caller before the request reaches the controller. The controller then calls the **Billing service proxy**.
3. The **Billing service proxy** evaluates **Write permission and ownership** against the caller and the account ID in that invocation.
4. If the rule allows the call, **Change billing email** runs. If the rule denies it, **No change** means the service method body never runs.

Request authorization and method authorization have different jobs. The request boundary decides who can reach an endpoint. The service boundary decides who can perform the business operation. Keep both. A request rule can reject an anonymous caller without running controller code, while the service rule still protects calls from another Spring bean that never pass through the original controller.

Use `@PreAuthorize` when the decision can be made before the method runs. The annotation takes a Spring Expression Language expression, often called SpEL. That expression can read the current `Authentication`, refer to method arguments, and call a Spring bean. Keep the expression short: it should show which conditions must hold, while ordinary Java code handles the ownership lookup.

Do not annotate every helper. Put the rule on the public operation other beans call. A private formatter or a repository helper does not become a useful security boundary just because it has an annotation. Conversely, unannotated public operations are not denied by default. If you add a second way to update the billing email, review it as a second operation boundary.

**Key points**
- An authority says what a caller may do; ownership says which account they may do it to.
- Use request rules for HTTP access and method rules for business operations.
- Use `@PreAuthorize` to deny a write before the method body can change state.

## Build the Billing Boundary

The example uses Spring Boot’s `spring-boot-starter-webmvc` and `spring-boot-starter-security`. Place the Java files under `com.example.billing`, alongside your Boot application class, so component scanning discovers them. The account store starts with two records and resets on restart. It lets you exercise the rule without a database; it is not a persistence design.

Activate method security explicitly. Adding the security starter does not activate `@PreAuthorize` on its own. Here, HTTP Basic identifies demo users with a username and password. Both users have `billing:write`, so Alice’s attempt to modify Bob’s account isolates the ownership check rather than failing on a missing authority.

```java
package com.example.billing;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
@EnableMethodSecurity
public class BillingSecurityConfiguration {

    @Bean
    SecurityFilterChain billingSecurity(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
                .httpBasic(Customizer.withDefaults())
                .build();
    }

    @Bean
    InMemoryUserDetailsManager billingUsers() {
        return new InMemoryUserDetailsManager(
                User.withUsername("alice")
                        .password("{noop}demo-alice")
                        .authorities("billing:write")
                        .build(),
                User.withUsername("bob")
                        .password("{noop}demo-bob")
                        .authorities("billing:write")
                        .build());
    }
}
```

The `{noop}` prefix tells Spring Security not to hash these passwords. Use these throwaway credentials only in a local exercise. This configuration leaves cross-site request forgery (CSRF) protection in place. By default, CSRF protection requires a valid token for HTTP methods other than `GET`, `HEAD`, `TRACE`, and `OPTIONS`. The billing `PUT` therefore needs a valid CSRF token; attaching the user’s credentials alone is not enough. The tests supply that token explicitly; do not disable the protection just to make a test pass.

The store uses immutable records and a `ConcurrentHashMap`, a map that supports concurrent access. `find` returns the record or `null`; the policy treats a missing account as a denial. `computeIfPresent` replaces the record for one key without overwriting unrelated entries.

```java
package com.example.billing;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

import org.springframework.stereotype.Repository;

@Repository
public class BillingAccountStore {

    private final ConcurrentHashMap<String, Account> accounts =
            new ConcurrentHashMap<>(Map.of(
                    "acct-100", new Account("alice", "alice@example.test"),
                    "acct-200", new Account("bob", "bob@example.test")));

    public Account find(String accountId) {
        return accounts.get(accountId);
    }

    public void changeEmail(String accountId, String email) {
        accounts.computeIfPresent(accountId,
                (id, account) -> new Account(account.owner(), email));
    }

    public record Account(String owner, String email) {
    }
}
```

A policy bean is an ordinary Spring object that answers an authorization question. This one accepts the authenticated identity and target account ID. It never accepts an asserted owner from a request body. The bean name `billingAccess` is explicit because the expression uses it to find the bean.

```java
package com.example.billing;

import org.springframework.security.core.Authentication;
import org.springframework.stereotype.Component;

@Component("billingAccess")
public class BillingAccess {

    private final BillingAccountStore accounts;

    public BillingAccess(BillingAccountStore accounts) {
        this.accounts = accounts;
    }

    public boolean owns(Authentication authentication, String accountId) {
        BillingAccountStore.Account account = accounts.find(accountId);
        return account != null && account.owner().equals(authentication.getName());
    }
}
```

`hasAuthority('billing:write')` matches the exact authority string. The `and` operator short-circuits: if the caller lacks the authority, the account lookup does not run. `@P("accountId")` explicitly gives the first argument a name for the expression, so `#accountId` does not depend on the Java compiler retaining parameter names with `-parameters`.

```java
package com.example.billing;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.parameters.P;
import org.springframework.stereotype.Service;

@Service
public class BillingService {

    private final BillingAccountStore accounts;

    public BillingService(BillingAccountStore accounts) {
        this.accounts = accounts;
    }

    @PreAuthorize("hasAuthority('billing:write') and @billingAccess.owns(authentication, #accountId)")
    public void changeEmail(@P("accountId") String accountId, String email) {
        accounts.changeEmail(accountId, email);
    }
}
```

The controller adapts HTTP input to the service call. It obtains `accountId` from the path and the new email from the JSON body. It does not accept a username or decide who owns the account. This example focuses on authorization; a real endpoint should also validate the proposed address before storing it.

```java
package com.example.billing;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class BillingController {

    private final BillingService billing;

    public BillingController(BillingService billing) {
        this.billing = billing;
    }

    @PutMapping("/accounts/{accountId}/billing-email")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void updateEmail(@PathVariable("accountId") String accountId,
            @RequestBody ChangeEmailRequest request) {
        billing.changeEmail(accountId, request.email());
    }

    public record ChangeEmailRequest(String email) {
    }
}
```

```mermaid
flowchart TD
    Controller["BillingController"] --> Service["BillingService proxy"]
    Service --> Authority["billing:write authority"]
    Authority -->|present| Owner["BillingAccess ownership check"]
    Authority -->|absent| Denied["Access denied"]
    Owner -->|owns account| Store["BillingAccountStore update"]
    Owner -->|not owner or missing| Denied
```

1. `BillingController` passes the account ID and new address to the **BillingService proxy**.
2. The proxy checks the **billing:write authority** first. If it is absent, **Access denied** stops the call without looking up the account.
3. If the authority is present, the **BillingAccess ownership check** reads the account and compares its owner with the caller’s name.
4. If the caller owns the account, the target method runs and performs the **BillingAccountStore update**. If ownership does not match or no account exists, **Access denied** stops the call before the update. The HTTP adapter returns `204 No Content` only when the service returns normally.

**Key points**
- `@EnableMethodSecurity` activates `@PreAuthorize`; the security starter alone does not.
- Match permission strings with `hasAuthority`, and use `@P` when you want an explicit expression argument name.
- Read the caller from `Authentication` and the owner from trusted application data.

## Under the Hood

When you write `@PreAuthorize`, there are two distinct phases. At startup, Spring prepares a route through the authorization code. At runtime, Spring Security uses that route to make a new decision for each invocation. It does not calculate an ownership decision when it builds the application.

### Startup: Build the Proxy

`@EnableMethodSecurity` imports method-security configuration. Its default settings enable pre- and post-invocation annotations in proxy mode. For `@PreAuthorize`, the configuration exposes a `DeferringMethodInterceptor` as the advisor. Its pointcut selects methods, and its advice delegates to an `AuthorizationManagerBeforeMethodInterceptor` backed by a `PreAuthorizeAuthorizationManager`.

As Spring initializes `BillingService`, its auto-proxy infrastructure identifies the service as a match for the advisor. The container exposes the proxy as the bean that other components inject. The target is still the `BillingService` instance with its original method body and constructor-injected store. The proxy has the matching interceptor in its dispatch path. Because this service exposes no interface, it can be proxied with a generated subclass.

`BillingController` therefore holds the proxy reference, not a separately constructed `BillingService`. Spring does not rewrite the body of `changeEmail`. That is why the exact reference used for the call determines whether the rule runs.

### Runtime: Check This Invocation

```mermaid
sequenceDiagram
    participant Ctrl as Ctrl
    participant Proxy as Proxy
    participant Advisor as DeferringMethodInterceptor
    participant Gate as Gate
    participant Authz as Authz
    participant Target as Target
    Ctrl->>Proxy: changeEmail account and email
    Proxy->>Advisor: Dispatch MethodInvocation
    Advisor->>Gate: Delegate MethodInvocation
    Gate->>Authz: Authorize invocation with caller supplier
    Authz-->>Gate: Grant or deny
    alt Granted
        Gate->>Target: Proceed with invocation
        Target-->>Gate: Return normally
        Gate-->>Advisor: Return normally
        Advisor-->>Proxy: Return normally
        Proxy-->>Ctrl: Return normally
    else Denied
        Gate-->>Advisor: Throw access denied
        Advisor-->>Proxy: Propagate denial
        Proxy-->>Ctrl: Propagate denial
    end
```

1. **Ctrl**, the controller, calls **Proxy** with the account ID and email. **Proxy** dispatches a `MethodInvocation` describing the method and carrying its arguments to the deferring advisor, which delegates it to **Gate**, the `AuthorizationManagerBeforeMethodInterceptor`.
2. **Gate** calls **Authz**, the `PreAuthorizeAuthorizationManager`, with the invocation and a supplier of `Authentication`. A supplier is a function that obtains a value when asked; this lets authorization fetch the caller only if the rule needs it.
3. **Authz** resolves the annotation and evaluates its expression. The method-security expression handler creates an evaluation context for this invocation, including access to the caller, method arguments, and Spring beans. **Authz** returns a grant or denial to **Gate**.
4. On a grant, **Gate** proceeds through the invocation chain to **Target**, the real `BillingService`. **Target** calls the store. Normal completion passes back through **Gate** and **Proxy** to **Ctrl**.
5. On a denial, **Gate** throws an access-denied exception instead of proceeding. **Proxy** propagates it to **Ctrl**, and **Target** never runs. In this servlet application, Spring Security’s `ExceptionTranslationFilter` handles the exception when it propagates through the filter chain. For a signed-in caller here, the response is `403 Forbidden`.

The expression has three different sources of data. `hasAuthority` uses the authorities on the current `Authentication`; `#accountId` comes from the invocation argument and its `@P` name; `@billingAccess` resolves a bean from the application context. The expression structure and annotation metadata can be reused across calls. The argument values, caller, account record, and decision belong to the current invocation. Alice’s grant for `acct-100` is not a grant for Bob’s next call or even for Alice’s next account ID.

For this synchronous servlet example, the security context is available on the thread handling the request. `SecurityContextHolder` provides access to that context, which holds the `Authentication`. Spring Security ordinarily uses thread-local storage for the context in an imperative application. The gate, expression, ownership lookup, and method body run on the calling thread; the authorization step does not submit work to an executor. A call on another thread cannot rely on the request thread’s identity being present.

`@PostAuthorize` uses a separate path. An `AuthorizationManagerAfterMethodInterceptor` proceeds with the invocation first and then asks a `PostAuthorizeAuthorizationManager` to authorize the result. The expression can refer to the result as `returnObject`. This is useful when a read must load an object to know who owns it. It protects what the caller receives, not whether the query or any side effect executed.

### See It Yourself

Add these levels to your local `application.yml`:

```yaml
logging:
  level:
    org.springframework.security.authorization.method: TRACE
    org.springframework.security.web.access.ExceptionTranslationFilter: TRACE
```

Run the owner and non-owner HTTP tests in the last section with a breakpoint in `AuthorizationManagerBeforeMethodInterceptor.invoke` and one on the first line of `BillingService.changeEmail`. Both requests stop in the interceptor. Inspect the method arguments and the caller, then continue. Only Alice’s request for `acct-100` reaches the service breakpoint. For her request to `acct-200`, follow the exception to `ExceptionTranslationFilter`. Use trace logging for local diagnosis; invocation details can expose arguments you would not want in production logs.

**Key points**
- Startup selects methods and builds proxies; runtime supplies the caller and arguments and evaluates the rule.
- A pre-invocation denial skips the target method rather than undoing its work.
- The default imperative security context follows the calling thread, not every task that originates from it.

## Make the Rule Hold Under Load

### A Call Inside the Target Bypasses the Proxy

A common mistake is to add an unsecured convenience method that calls a secured method on the same object. In the following alternative, calling `changeDefaultEmail` on a Spring-managed `UnsafeBillingOperations` does not trigger the rule on `changeEmail`. The call uses `this`, which refers to the target already executing the outer method.

```java
package com.example.billing;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.parameters.P;

public class UnsafeBillingOperations {

    private final BillingAccountStore accounts;

    public UnsafeBillingOperations(BillingAccountStore accounts) {
        this.accounts = accounts;
    }

    public void changeDefaultEmail(String email) {
        this.changeEmail("acct-100", email); // Bypasses the proxy.
    }

    @PreAuthorize("hasAuthority('billing:write') and @billingAccess.owns(authentication, #accountId)")
    public void changeEmail(@P("accountId") String accountId, String email) {
        accounts.changeEmail(accountId, email);
    }
}
```

The safer structure is to keep the secured operation in `BillingService` and inject that bean into the convenience operation. The name “default” does not give the caller access; Bob still cannot change `acct-100` through this path.

```java
package com.example.billing;

import org.springframework.stereotype.Service;

@Service
public class DefaultBillingOperations {

    private final BillingService billing;

    public DefaultBillingOperations(BillingService billing) {
        this.billing = billing;
    }

    public void changeDefaultEmail(String email) {
        billing.changeEmail("acct-100", email); // Crosses the secured proxy.
    }
}
```

```mermaid
flowchart TD
    Caller["Calling bean"] --> Unsafe["Unsafe convenience method"]
    Unsafe --> Direct["Direct call on this"]
    Direct --> Unchecked["Unchecked write"]
    Caller --> Safe["Safe convenience method"]
    Safe --> Proxy["BillingService proxy"]
    Proxy -->|granted| Checked["Checked write"]
    Proxy -->|denied| Stopped["No write"]
```

1. A **Calling bean** can enter the **Unsafe convenience method**, whose outer method has no authorization rule.
2. The **Direct call on this** stays on the target. It does not reach a proxy, so the annotated inner method performs an **Unchecked write**.
3. With the **Safe convenience method**, the **Calling bean** enters `DefaultBillingOperations`, which delegates to the injected **BillingService proxy**.
4. A grant at the proxy leads to a **Checked write**. A denial leads to **No write** because the target method is not entered.

The same reasoning applies to manually constructing a service with `new`: the result is not the Spring proxy. Also keep methods that rely on class-based advice overridable. A `final` method cannot be overridden and is silently not advised by a class-based proxy; a `final` class that needs such a proxy causes startup to fail. The sample uses a non-final class and a public, non-final operation.

### An Ownership Check Costs More Than an Authority Check

In the demo, a lookup is a map read. With a database-backed policy, each attempt that passes the authority check might borrow a connection and issue an ownership query, even if the policy ultimately denies the call. Under concurrency, that extra query competes with the update for connection-pool capacity. Check the cheap authority first, index the account lookup, and measure the authorization query separately from the mutation. Avoid invoking an ownership-querying policy once per item when fetching a list; scope the list query to the caller instead.

Do not assume that a transaction on the target method includes the pre-authorization query. With the usual advisor ordering, pre-authorization can run before the target’s transaction starts. Even putting a read and a write in the same transaction does not automatically make the authorization fact immutable. If ownership can change between lookup and update, the first statement can see Alice as the owner while the second statement updates a row now owned by Bob.

For a database-backed version, keep the entry rule and also make the owner part of the update predicate. The owner value comes from the authenticated identity, not the client. This is PostgreSQL prepared-statement syntax; `$1`, `$2`, and `$3` stand for the new email, account ID, and trusted owner ID.

```sql
PREPARE change_billing_email(text, text, text) AS
UPDATE billing_account
SET billing_email = $1
WHERE account_id = $2
  AND owner_id = $3; -- The write still requires the same owner.
```

Check the affected-row count: one means PostgreSQL reports an update; zero means no row was updated. Treat zero as an unsuccessful write, not as proof that the account did not exist or that the ownership predicate failed. Decide how to report a missing or inaccessible row without exposing which accounts exist. This predicate closes the gap for ownership stored on that row. If access also depends on membership or account state stored elsewhere, design the write guard around those facts as well.

### A Worker Is a Different Caller Boundary

A scheduled task or a queue consumer does not automatically inherit Alice’s request identity. For short-lived tasks on a local executor that intentionally run on behalf of a caller, Spring Security provides `DelegatingSecurityContextExecutor` to carry a security context to the worker and clean it up afterward. That is context propagation, not permission renewal. A durable job can run after a permission is revoked or ownership changes. Design that job to authorize at execution time using an identity and policy appropriate for the worker, rather than assuming yesterday’s request grant still holds.

**Key points**
- A call on `this` or an object created with `new` does not cross the Spring proxy.
- A database lookup inside a policy consumes real connection-pool capacity.
- When ownership can change, enforce the ownership predicate at the write as well.
- A worker needs an explicit identity and authorization decision; it does not inherit the request by default.

## What Method Security Is NOT

```mermaid
flowchart TD
    Rule["Authorization requirement"] --> Request["Can caller reach endpoint"]
    Rule --> Operation["Can caller run this operation"]
    Rule --> Data["Which rows can caller see"]
    Request --> Filter["Request authorization"]
    Operation --> Method["Method authorization"]
    Data --> Query["Scoped query"]
```

1. An **Authorization requirement** can describe entry to an endpoint, permission to invoke an operation, or visibility of individual records. Identify which decision you need.
2. **Can caller reach endpoint** maps to **Request authorization**. The filter chain handles this before calling the controller.
3. **Can caller run this operation** maps to **Method authorization**. The service boundary can use the actual arguments, including the requested account ID.
4. **Which rows can caller see** maps to a **Scoped query**. The database returns only the eligible rows, rather than letting application code load a broader result and filter it later.

### Not a Replacement for the Filter Chain

`@PreAuthorize` does not identify a caller from HTTP credentials, establish a security context for a servlet request, or apply CSRF protection. The request filter chain does those jobs. Method security can then use the identity it was given. If a scheduled job invokes `BillingService` without an identity, no HTTP filter is there to turn a failure into a response. The job has to handle that failure in its own execution environment.

### Not a Way to Undo a Write

A rule on the result runs after the method body. This example puts the check on the wrong side of the operation. To demonstrate this behavior, register `LateCheckBillingService` as a Spring bean in a test configuration and call it through the injected proxy. If Alice calls that proxy for Bob’s account, the map can already contain the new email when Spring Security denies the result.

```java
package com.example.billing;

import org.springframework.security.access.prepost.PostAuthorize;
import org.springframework.security.core.parameters.P;

public class LateCheckBillingService {

    private final BillingAccountStore accounts;

    public LateCheckBillingService(BillingAccountStore accounts) {
        this.accounts = accounts;
    }

    @PostAuthorize("hasAuthority('billing:write') and @billingAccess.owns(authentication, #accountId)")
    public void changeEmail(@P("accountId") String accountId, String email) {
        accounts.changeEmail(accountId, email); // Runs before the authorization check.
    }
}
```

Do not rely on rollback to rescue this design. A transaction may have completed before the denial, depending on advisor ordering, and a transaction cannot recall a sent email or an HTTP request to a payment provider. Use the pre-invocation rule on `BillingService` for writes. Use a result check for a read only when loading the object before you decide to disclose it is acceptable.

### Not a Substitute for Filtering at the Data Source

`@PostFilter` can remove unauthorized elements from a supported return value after a method runs. It does not turn those tests into a SQL `WHERE` clause. If a repository query first fetches 50 accounts without an owner predicate, post-filtering that page might yield only two visible accounts even when more owned accounts exist on subsequent pages. The application did unnecessary work, and the page no longer means “the next 50 accounts Alice can see.”

Apply the ownership predicate before pagination. Use a unique sort key or a stable tie-breaker so the page order is deterministic. This example assumes `account_id` is unique and that the first parameter comes from the authenticated caller.

```sql
PREPARE list_owned_billing_accounts(text, integer, integer) AS
SELECT account_id, billing_email
FROM billing_account
WHERE owner_id = $1 -- Scope the result before choosing the page.
ORDER BY account_id
LIMIT $2 OFFSET $3;
```

**Key points**
- Keep authentication and HTTP protections in the filter chain.
- Use `@PostAuthorize` to guard disclosure, not to prevent a mutation.
- Filter by owner before paginating, not after loading the page.

## Putting It All Together

Verify the boundary from both sides. An HTTP test shows what happens when a signed-in caller crosses the filter chain and reaches the service. A direct call through the injected bean shows whether the operation remains protected without an HTTP request. In both cases, assert the state after a denial. A status code by itself cannot prove that a write did not happen.

```mermaid
flowchart TD
    Tests["Billing security tests"] --> Owner["Owner with permission"]
    Tests --> NonOwner["Non-owner with permission"]
    Tests --> NoPermission["Owner without permission"]
    Owner --> Changed["204 and email changed"]
    NonOwner --> UnchangedHttp["403 and email unchanged"]
    NoPermission --> UnchangedBean["Exception and email unchanged"]
```

1. **Billing security tests** exercise the actual Spring-managed controller and service, rather than a manually constructed service.
2. **Owner with permission** sends a request for `acct-100` as Alice with `billing:write`. **204 and email changed** confirms that the target executed and wrote the proposed address.
3. **Non-owner with permission** sends a request for `acct-200` as Alice with the same authority. **403 and email unchanged** proves that the authority alone is insufficient and the denied request did not mutate Bob’s record.
4. **Owner without permission** calls the injected service directly as Alice with only `billing:read`. **Exception and email unchanged** proves that ownership alone is insufficient and that the method rule does not depend on the controller.

For this test, add the Boot `spring-boot-starter-webmvc-test` and `org.springframework.security:spring-security-test` test dependencies. `@SpringBootTest` builds the application context, and `@AutoConfigureMockMvc` supplies `MockMvcTester` for exercising the servlet application without opening a network port. `@WithMockUser` supplies an authenticated test identity with the named authorities; these tests verify authorization, not password validation. The two HTTP tests include a valid CSRF token so they reach the method rule instead of failing earlier.

```java
package com.example.billing;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;

@SpringBootTest
@AutoConfigureMockMvc
class BillingMethodSecurityTest {

    private final MockMvcTester mvc;
    private final BillingService billing;
    private final BillingAccountStore accounts;

    @Autowired
    BillingMethodSecurityTest(MockMvcTester mvc, BillingService billing,
            BillingAccountStore accounts) {
        this.mvc = mvc;
        this.billing = billing;
        this.accounts = accounts;
    }

    @Test
    @WithMockUser(username = "alice", authorities = "billing:write")
    void ownerWithPermissionCanChangeEmail() {
        assertThat(mvc.put().uri("/accounts/acct-100/billing-email")
                .with(csrf())
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"email":"alice-new@example.test"}
                        """))
                .hasStatus(HttpStatus.NO_CONTENT);

        assertThat(accounts.find("acct-100").email()).isEqualTo("alice-new@example.test");
    }

    @Test
    @WithMockUser(username = "alice", authorities = "billing:write")
    void nonOwnerGetsForbiddenAndDoesNotChangeEmail() {
        String originalEmail = accounts.find("acct-200").email();

        assertThat(mvc.put().uri("/accounts/acct-200/billing-email")
                .with(csrf())
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                        {"email":"unwanted@example.test"}
                        """))
                .hasStatus(HttpStatus.FORBIDDEN);

        assertThat(accounts.find("acct-200").email()).isEqualTo(originalEmail);
    }

    @Test
    @WithMockUser(username = "alice", authorities = "billing:read")
    void ownerWithoutPermissionCannotCallServiceDirectly() {
        String originalEmail = accounts.find("acct-100").email();

        assertThatThrownBy(() -> billing.changeEmail("acct-100", "unwanted@example.test"))
                .isInstanceOf(AccessDeniedException.class);

        assertThat(accounts.find("acct-100").email()).isEqualTo(originalEmail);
    }
}
```

With the demo classes and test in place, run the focused suite from the Maven project root:

```bash
mvn -Dtest=BillingMethodSecurityTest test
```

When reviewing a new entry point, follow the object reference as well as the business rule. Does the call cross the protected bean’s proxy? Does the rule use the actual resource ID and a trusted caller identity? If the backing data can change after authorization, does the write still enforce the relevant condition? Those questions catch three different failures: bypassing the check, checking the wrong resource, and making a correct decision that is no longer valid when the write happens.

**Key points**
- Test an allowed call and vary authority and ownership independently in denial tests.
- Assert that denied calls leave state unchanged, not just that they return `403`.
- Exercise the injected service bean directly to prove the rule does not live only at the HTTP boundary.
