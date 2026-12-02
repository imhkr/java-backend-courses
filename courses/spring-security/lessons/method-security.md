# Method Security

Your support team uses `POST /refunds/R-104/approval` to approve refunds. The web application checks who sent the request and requires the `refund:approve` permission. A support agent without that permission gets a `403 Forbidden` response.

Then you add a message consumer that can approve the same refund. It calls the same Java service, but it never sends an HTTP request. The web rule still protects the endpoint; it says nothing about the new caller. Your team now has two ways to reach a write and only one place that checks permission.

You move the approval rule to the service method. The web endpoint still requires a signed-in caller, but the service now decides whether that caller may approve a refund. A message consumer without an authenticated identity fails closed instead of inheriting permission just because it runs inside the application.

The catch is that putting an annotation on a Java method does not change the method body. Spring installs a wrapper called a proxy around the service bean. The check runs when a call crosses that wrapper, not whenever Java executes the annotated method. That distinction determines which refactors are safe.

**Method security is authorization at a Spring bean’s method boundary, where Spring checks the caller’s identity and permissions before allowing an invocation or before returning its result.**

## Put the Rule Where the Operation Lives

Authentication establishes who is calling. Authorization decides what that caller may do. Spring Security represents the current caller with an `Authentication` object, which carries an identity and a set of granted authorities. An authority is a permission string; in this lesson, `refund:approve` means the caller may approve refunds.

A request rule decides whether an HTTP request may reach application code. A method rule decides whether a caller who reaches a Java operation may run it. Keep both when they answer different questions: the request rule can require a signed-in caller for `/refunds/**`, while the method rule can require the exact approval authority. You do not need to duplicate the permission string in both places just to have two layers.

```mermaid
flowchart LR
    Http["HTTP caller"] --> Web["Request rule"]
    Web -->|"Allows request"| Approval["Approval method rule"]
    Consumer["Message consumer"] --> Approval
    Approval -->|"Allows invocation"| Write["Refund write"]
    Approval -->|"Denies invocation"| Denied["Access denied"]
```
1. The **HTTP caller** hits the **Request rule**, which decides whether the request can proceed to application code. If it denies the request, the approval service is never called.
2. The **Request rule** lets a signed-in caller reach the **Approval method rule** when the controller invokes the service.
3. The **Message consumer** has no HTTP request, so it reaches the **Approval method rule** directly by invoking the Spring-managed service. It must establish a trusted identity if it is supposed to approve anything.
4. The **Approval method rule** permits a caller with `refund:approve` to reach the **Refund write**.
5. The **Approval method rule** produces **Access denied** when an authenticated caller lacks the permission. The write does not run.

Start with `@PreAuthorize` for a command, meaning an operation that changes state. It evaluates a rule before entering the method body. It also works for a read when the available inputs, such as the caller and method arguments, are enough to make the decision. `@PostAuthorize` evaluates a rule after a method returns normally and can inspect the returned value. It can withhold a result, but it cannot prevent the work that produced it.

Choose the protected boundary by asking where the operation can be reached. If both a controller and a message consumer approve refunds, neither adapter is the shared boundary. Make the approval service the boundary, and keep the write implementation behind it. If other components can update the same record directly, annotating one service does not secure those alternate paths.

**Key points**
- Request rules protect HTTP entry points; method rules protect calls through a Spring bean’s proxy.
- Put `@PreAuthorize` at the shared service boundary for commands.
- An authority grants permission to attempt an operation; it does not guarantee the operation is valid.

## Secure and Test a Refund Service

Enable method security explicitly. `@EnableMethodSecurity` enables `@PreAuthorize` and `@PostAuthorize` by default. Adding the security starter does not, by itself, activate those method annotations. Put the configuration in a package your Boot application scans, or import it explicitly.

The example uses the `spring-boot-starter-security` and `spring-boot-starter-webmvc` starters. For the test, add `spring-boot-starter-test` and `org.springframework.security:spring-security-test` in test scope. The code blocks belong to the same package; put each public top-level type in a file with its name.

```java
package com.example.refunds;

import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity;

@Configuration(proxyBeanMethods = false)
@EnableMethodSecurity // Installs advisors for the method security annotations.
public class MethodSecurityConfiguration {
}
```

Define the command on a public, non-final method of a Spring-managed service. The expression passed to `@PreAuthorize` uses Spring Expression Language, or SpEL, to call a security check. `hasAuthority` compares the supplied string to the caller’s granted authorities without adding a prefix. An authority named `ROLE_REFUND_APPROVER` is not the same as `refund:approve`.

```java
package com.example.refunds;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.stereotype.Service;

@Service
public class RefundApprovalService {

    private final RefundLedger ledger;

    public RefundApprovalService(RefundLedger ledger) {
        this.ledger = ledger;
    }

    @PreAuthorize("hasAuthority('refund:approve')") // Check before the ledger changes.
    public void approve(String refundId) {
        ledger.approve(refundId);
    }
}
```

Use an in-memory ledger so you can observe whether a denied call changed anything. A new entry starts as `false`, meaning pending. The conditional `replace` changes it to `true` only if the entry exists and is still pending. That single map operation also keeps concurrent approvals from both succeeding in this example. The map is local to one application process and loses its contents on restart; it is not a production refund store.

```java
package com.example.refunds;

import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import org.springframework.stereotype.Component;

@Component
public class RefundLedger {

    private final ConcurrentMap<String, Boolean> approvals = new ConcurrentHashMap<>();

    public void addPending(String refundId) {
        if (approvals.putIfAbsent(refundId, false) != null) {
            throw new IllegalStateException("Refund already exists: " + refundId);
        }
    }

    public void approve(String refundId) {
        if (!approvals.replace(refundId, false, true)) {
            throw new IllegalStateException("Refund is not pending: " + refundId);
        }
    }

    public boolean isApproved(String refundId) {
        return Boolean.TRUE.equals(approvals.get(refundId));
    }
}
```

The controller receives the service from Spring instead of constructing it. Constructor injection gives the controller the managed reference, which is the proxy when method security applies. The controller returns `204 No Content` only after the call succeeds. The ledger must already contain the refund, as it does in the test; mapping domain failures to HTTP responses is separate from this example.

```java
package com.example.refunds;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class RefundApprovalController {

    private final RefundApprovalService approvals;

    public RefundApprovalController(RefundApprovalService approvals) {
        this.approvals = approvals;
    }

    @PostMapping("/refunds/{refundId}/approval")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void approve(@PathVariable("refundId") String refundId) {
        approvals.approve(refundId); // Invoke the injected service, not a new instance.
    }
}
```

```mermaid
sequenceDiagram
    participant Ctrl as Controller
    participant Svc as Approval proxy
    participant Target as Approval service target
    participant Data as Ledger
    Ctrl->>Svc: approve R-104
    alt Has refund:approve
        Svc->>Target: Invoke approve R-104
        Target->>Data: Approve if pending
        alt Refund exists and is pending
            Data-->>Target: Write completes
            Target-->>Svc: Return normally
            Svc-->>Ctrl: Invocation returns
        else Refund missing or not pending
            Data-->>Target: Throw IllegalStateException
            Target-->>Svc: Propagate state failure
            Svc-->>Ctrl: Propagate state failure
        end
    else Authenticated caller lacks refund:approve
        Svc-->>Ctrl: Throw access denied
    end
```
1. The **Controller** asks the **Approval proxy** to approve `R-104`. The authorization check runs before the **Approval service target** is entered.
2. If the caller has `refund:approve`, the **Approval proxy** invokes the **Approval service target**, which calls the **Ledger**.
3. The **Ledger** changes a pending refund to approved and returns normally. The call returns through the target and proxy, and the **Controller** produces `204`. If the refund is missing or not pending, the ledger throws instead, and the controller does not produce the success response.
4. If the authenticated caller lacks `refund:approve`, the **Approval proxy** throws an access-denied exception to the **Controller**. Neither the target nor the ledger is called.

Test both paths through the injected service. `@SpringJUnitConfig` loads a small Spring context, and `@WithMockUser` lets Spring Security’s test support set up an authenticated identity for the test. The denial test checks the exception and the unchanged state. The allow test matters just as much: it catches a misspelled authority or a rule that accidentally rejects everyone.

```java
package com.example.refunds;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.context.junit.jupiter.SpringJUnitConfig;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

@SpringJUnitConfig({
        MethodSecurityConfiguration.class,
        RefundApprovalService.class,
        RefundLedger.class
})
class RefundApprovalServiceTest {

    private final RefundApprovalService approvals;
    private final RefundLedger ledger;

    @Autowired
    RefundApprovalServiceTest(RefundApprovalService approvals, RefundLedger ledger) {
        this.approvals = approvals;
        this.ledger = ledger;
    }

    @Test
    @WithMockUser(username = "casey", authorities = "refund:view")
    void deniesApprovalWithoutChangingState() {
        String refundId = "R-DENIED";
        ledger.addPending(refundId);

        assertThrows(AccessDeniedException.class, () -> approvals.approve(refundId));
        assertFalse(ledger.isApproved(refundId));
    }

    @Test
    @WithMockUser(username = "riley", authorities = "refund:approve")
    void approvesWhenCallerHasAuthority() {
        String refundId = "R-ALLOWED";
        ledger.addPending(refundId);

        approvals.approve(refundId);

        assertTrue(ledger.isApproved(refundId));
    }
}
```

This is a method authorization test, not a test of how real identities acquire authorities. It also does not verify HTTP error mapping. Those are separate contracts. A plain unit test using `new RefundApprovalService(ledger)` can test the method body but cannot tell you whether Spring enforces its annotation.

**Key points**
- Add `@EnableMethodSecurity`; the starter alone does not activate method checks.
- Use exact permission strings with `hasAuthority`.
- Test the injected Spring bean and verify that denial leaves state unchanged.

## Under the Hood

An advisor pairs a selection rule with code that runs around a method call. An interceptor is that code: it can inspect the invocation, continue it, or stop it. Spring’s proxy-based aspect-oriented programming infrastructure applies advisors without requiring the service body to call a security API.

At startup, `@EnableMethodSecurity` imports configuration that registers infrastructure for method security. For `@PreAuthorize`, that infrastructure includes an `AuthorizationManagerBeforeMethodInterceptor` associated with the annotation and a `PreAuthorizeAuthorizationManager` that evaluates the rule. As Spring creates application beans, its auto-proxy infrastructure identifies eligible beans and returns a proxy for them. It does not decide whether Riley is authorized at startup: there is no Riley invocation yet.

The sample service has no interface, so Spring uses a class-based proxy, a generated subclass that can override eligible methods and route calls through interceptors. JDK interface proxies, when used, implement the service’s interfaces instead. Neither mechanism rewrites the original method body. An injected caller sees the managed proxy; the service implementation remains the target that the proxy calls after the checks pass.

At run time, a method invocation carries information about the method, arguments, and target. The before-method interceptor hands that invocation and a supplier of the current `Authentication` to its authorization manager. A supplier is a deferred lookup: Spring Security can retrieve the identity when the expression actually needs it. `hasAuthority` needs it.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Proxy as Spring proxy
    participant Before as Before interceptor
    participant Check as Rule manager
    participant Target as Service target
    Caller->>Proxy: approve R-104
    Proxy->>Before: Intercept invocation
    Before->>Check: Authorize with invocation and Authentication supplier
    Check->>Check: Evaluate hasAuthority
    alt Authority check grants access
        Check-->>Before: Return granted decision
        Before->>Target: Continue invocation
        Target-->>Before: Return or throw
        Before-->>Proxy: Propagate invocation outcome
        Proxy-->>Caller: Propagate invocation outcome
    else Authority check denies access
        Check-->>Before: Return denied decision
        Before-->>Proxy: Throw access denied
        Proxy-->>Caller: Propagate denial
    else No Authentication in the context
        Check-->>Before: Propagate AuthenticationCredentialsNotFoundException from supplier
        Before-->>Proxy: Propagate missing credentials
        Proxy-->>Caller: Propagate missing credentials
    end
```
1. The **Caller** invokes `approve("R-104")` on the **Spring proxy**, the reference supplied by Spring.
2. The **Spring proxy** runs the matching before-method advice, implemented by `AuthorizationManagerBeforeMethodInterceptor`.
3. The **Before interceptor** passes the method invocation and an `Authentication` supplier to `PreAuthorizeAuthorizationManager`.
4. The **Rule manager** evaluates `hasAuthority('refund:approve')` using the method’s security metadata, not the request URL. The expression needs the supplier to obtain the caller’s authentication.
5. On a grant, the interceptor proceeds down the chain. The **Service target** runs if no later advice stops the call, and its return value or exception propagates to the caller.
6. On a denial, the interceptor throws an access-denied exception by default. If the context contains no `Authentication`, the supplier instead throws `AuthenticationCredentialsNotFoundException` during evaluation, so the manager does not return a decision. Neither failure enters the target.

The manager resolves the annotation and uses parsed expression metadata that Spring Security can cache for reuse. Evaluation is per invocation: the expression can be reused, but the caller, arguments, and decision cannot be treated as startup constants. The method security expression handler builds an evaluation context for the call. That context gives the expression access to method arguments and security operations, including the authority check. The caller’s permissions arrive with the `Authentication`; a simple `hasAuthority` rule does not query a user database for every call.

By default, `SecurityContextHolder` uses a thread-local strategy, which associates a `SecurityContext` with the current thread. A `SecurityContext` holds the current `Authentication`. For an authenticated servlet request, the security filter chain makes the context available for the request and clears it when processing is done. The proxy and its interceptor run synchronously on the calling thread. They do not allocate a security worker or copy the identity to another thread.

If an authenticated caller lacks an authority, the default denial path throws an exception assignable to `AccessDeniedException`. In HTTP processing, `ExceptionTranslationFilter` can turn that denial into a `403` for an authenticated caller. An unauthenticated caller may instead be sent to the application’s authentication entry point. In a direct service call with no `Authentication` in the context, a rule that needs it can throw `AuthenticationCredentialsNotFoundException`. A non-HTTP caller sees the exception, not an HTTP status.

A `@PostAuthorize` rule uses `AuthorizationManagerAfterMethodInterceptor` and `PostAuthorizeAuthorizationManager`. The interceptor first continues the call. On a normal return, the manager can evaluate an expression that refers to `returnObject`. A denial stops the result from reaching the caller, but the target method has already run. That timing matters more than the similarity between the annotation names.

### See It Yourself

Set this logging level in `application.yml` to inspect method authorization activity during a local run:

```yaml
logging:
  level:
    org.springframework.security.authorization.method: DEBUG
```

For a more precise trace, set breakpoints in `AuthorizationManagerBeforeMethodInterceptor.invoke` and `RefundApprovalService.approve`, then run the two service tests. In the denial test, the interceptor breakpoint is reached but the service breakpoint is not. In the allow test, execution reaches both, in that order. Inspect the call stack at the service breakpoint to see the generated proxy and the interceptor chain that led to the target.

**Key points**
- Startup builds the interception path; authorization runs on each matching invocation.
- The before interceptor can stop the call without entering the service body.
- The default security context belongs to the calling thread, not to the bean.

## Keep the Boundary Intact in Production

The most common design mistake is checking that an annotation exists rather than checking how the call reaches it. A call from one method to another on the same object is called self-invocation. Once the outer call has entered the target, a call through `this` stays on the target and does not cross the proxy again.

```mermaid
flowchart TD
    Entry["Caller"] --> Wrapper["Service proxy"]
    Wrapper --> Outer["Outer target method"]
    Outer -->|"Calls this.approve"| Local["Local approval body"]
    Outer -->|"Calls another injected bean"| Other["Approval proxy"]
    Other -->|"Permission granted"| Checked["Checked approval body"]
    Other -->|"Permission denied"| Stop["No approval write"]
```
1. The **Caller** enters through the **Service proxy**, which applies any rule matching the method actually called.
2. The **Service proxy** enters the **Outer target method** after any applicable check has passed. An unannotated outer method has no approval check of its own.
3. The **Outer target method** can call `this.approve` and enter the **Local approval body** directly. The annotation on the inner method is not evaluated on this route.
4. Alternatively, the **Outer target method** can call a separate injected bean through its **Approval proxy**, creating a new intercepted invocation.
5. When permission is granted, the **Approval proxy** enters the **Checked approval body**.
6. When permission is denied, the **Approval proxy** stops the call at **No approval write**.

Here is the wrong shape. This is an illustrative class, not an additional bean to register beside the working service. If you register it, injecting its proxy does not fix `approveFromQueue`, because the annotated inner call still occurs on the target.

```java
package com.example.refunds;

import org.springframework.security.access.prepost.PreAuthorize;

public class SelfInvokingRefundService {

    private final RefundLedger ledger;

    public SelfInvokingRefundService(RefundLedger ledger) {
        this.ledger = ledger;
    }

    public void approveFromQueue(String refundId) {
        this.approve(refundId); // Wrong: stays inside the target object.
    }

    @PreAuthorize("hasAuthority('refund:approve')")
    public void approve(String refundId) {
        ledger.approve(refundId);
    }
}
```

The right shape is a separate adapter that calls the protected bean. The adapter below is an application component, not a broker listener. It assumes the caller has already established a trusted identity on the current thread. It does not grant a permission based on a message field supplied by the sender.

```java
package com.example.refunds;

import org.springframework.stereotype.Component;

@Component
public class RefundQueueAdapter {

    private final RefundApprovalService approvals;

    public RefundQueueAdapter(RefundApprovalService approvals) {
        this.approvals = approvals;
    }

    public void handleApproval(String refundId) {
        approvals.approve(refundId); // Right: crosses the injected service proxy.
    }
}
```

If there is only one meaningful entry method, you may not need to split the class. Annotate that externally invoked method and leave its internal helpers unannotated. If a helper is also an independently callable operation that requires its own check, a separate bean gives it a boundary you can test. With class-based proxies, a final method is silently not advised because the subclass cannot override it; a final class that needs such a proxy makes startup fail. Use public, non-final methods on a non-final class for this design.

### Do Not Authorize a Write After It Runs

`@PostAuthorize` is useful when a side-effect-free read must inspect its actual return value to decide whether to release it. It is the wrong place to check a permission already known before a write. If the following class were registered as a bean, a caller without `refund:approve` could receive a denial after the ledger had already changed.

```java
package com.example.refunds;

import org.springframework.security.access.prepost.PostAuthorize;

public class LateCheckedRefundService {

    private final RefundLedger ledger;

    public LateCheckedRefundService(RefundLedger ledger) {
        this.ledger = ledger;
    }

    @PostAuthorize("hasAuthority('refund:approve')") // Wrong: runs after the write.
    public void approve(String refundId) {
        ledger.approve(refundId);
    }
}
```

The `@PreAuthorize` in `RefundApprovalService` is the correction. A transaction is not a reason to keep the late check. Advisor ordering determines whether an after-method denial happens before or after a transaction commits, and a database rollback cannot recall a notification already sent to another system. Block the command before it starts.

### Budget for Threads, Queries, and Denials

When an executor runs a task on a different thread, the default thread-local security context does not automatically follow the task. An executor that runs the task inline uses the submitting thread’s context. For a short-lived task that intentionally acts for the submitting user, Spring Security provides `DelegatingSecurityContextExecutor`, which wraps submitted work so the context is established for the task and the worker’s previous context is restored afterward. For a durable queue job, define which identity is authorized to execute the job; do not assume a request identity is still available or appropriate hours later. Never solve a missing identity by making all worker calls administrators.

Keep expressions cheap. Matching an authority already on the caller is local work. A rule that consults a database or a policy service brings that dependency into every protected call. A list operation that calls a protected lookup for each of 100 items can turn one request into 100 permission lookups. Under load, those checks can occupy request threads and exhaust a connection pool before the application does useful work. Where access depends on which rows the caller can see, prefer restricting the database query to eligible rows over loading everything and discarding results in Java.

Handle denial at the calling boundary. A queue consumer should not let a permanent authorization failure take the same retry path as a temporary connection failure. Otherwise one unauthorized message can repeatedly occupy workers and obscure genuine outages. Record the operation, a correlation identifier, and the outcome without logging credentials or complete security contexts. Keep detailed method-security logging for diagnosis rather than enabling it by default in a busy production service.

**Key points**
- A same-object call bypasses the proxy; a call to an injected protected bean crosses it.
- Check permission before a write, not after a side effect.
- Decide how worker identities are established and keep permanent denials out of transient retry loops.

## What Method Security Is NOT

```mermaid
flowchart LR
    Request["HTTP request"] --> RequestRule["Request authorization"]
    RequestRule --> MethodRule["Method authorization"]
    Internal["Internal caller"] --> MethodRule
    MethodRule --> Domain["Refund state rule"]
    Domain --> Store["Persistent update"]
```
1. The **HTTP request** enters **Request authorization**, which decides whether HTTP processing can proceed.
2. **Request authorization** lets the adapter reach **Method authorization** when it calls the protected service. The request check does not decide whether the exact Java operation is allowed.
3. The **Internal caller** reaches **Method authorization** without an HTTP rule by calling the same proxied service.
4. **Method authorization** lets an authorized caller reach the **Refund state rule**, which checks whether the operation is valid for the record’s current state.
5. The **Refund state rule** allows a **Persistent update** only when the state permits it. Denial at either authorization boundary or failure of the state rule stops this path before the update.

### Not a Replacement for Request Rules

A service annotation does not secure an HTTP endpoint that never calls that service. It also cannot stop a denied request from consuming work earlier in request processing, such as parsing a body before the controller invokes the service. Keep HTTP rules for the HTTP surface and use the service rule where multiple entry points share the same operation.

### Not a Domain Invariant

A domain invariant is a condition that must hold regardless of who calls the code. In this example, an approval must transition a pending refund only once. A caller with `refund:approve` can still submit a duplicate or refer to a nonexistent record. The conditional ledger update enforces the state rule independently of the identity check.

For a persistent ledger, carry that same rule into an atomic database update. For a table with unique `refund_id` values, this PostgreSQL prepared-statement body updates one pending refund or no rows; the application must treat zero affected rows as no approval, not as success.

```sql
UPDATE refunds
SET status = 'APPROVED'
WHERE refund_id = $1
  AND status = 'PENDING'; -- Check eligibility in the same statement as the write.
```

### Not a Sandbox for Other Java Code

A method proxy is not a process boundary. Code that constructs the service itself, calls a public writer directly, or reaches the database through another path does not pass the approval interceptor. Keep data-changing dependencies out of adapters that do not need them, expose a deliberate service entry point, and test callers against that entry point. If separate processes share a database, database privileges and service boundaries still matter.

**Key points**
- Request authorization, method authorization, and state validation answer different questions.
- A valid authority does not make an invalid state transition legal.
- The proxy protects a call path, not every write to the same data.

## Putting It All Together

Start with the command and trace it from each caller to the state change. In this example, HTTP and message adapters both call `RefundApprovalService.approve`. The service checks `refund:approve` before touching the ledger. The ledger then checks and performs the state transition as one operation. Each layer has one reason to reject the call, and each rejection tells you something different.

```mermaid
flowchart TD
    Call["Call approval service"] --> Auth{"Has refund:approve"}
    Auth -->|"No"| Denial["Deny before write"]
    Auth -->|"Yes"| State{"Refund is pending"}
    State -->|"No"| Invalid["Reject state transition"]
    State -->|"Yes"| Approved["Record approval"]
```
1. **Call approval service** means invoking the Spring-managed service through its proxy, whether the call started at an HTTP controller or a queue adapter.
2. **Has refund:approve** is evaluated for that invocation. An authenticated caller without the authority takes the **No** branch to **Deny before write**. A missing identity also fails before the write.
3. With the authority, the **Yes** branch reaches **Refund is pending**. This is a state check, not another permission check.
4. If the refund is missing or not pending, the **No** branch leads to **Reject state transition**. No approval is recorded.
5. If the refund is pending, the **Yes** branch leads to **Record approval**. In the implementation, the pending check and write are atomic; the two boxes describe the decision, not two separate storage calls.

Before shipping, verify one allowed caller, one authenticated but unauthorized caller, and one caller with no established identity. Assert both the observed outcome and whether state changed. If you add an adapter or a worker, test its actual path into the service as well: a correct unit test of the ledger cannot catch an adapter that bypasses the proxy, and a correct HTTP test cannot prove a background caller has the intended identity.

A useful review question is: “Which object receives the call, and whose identity is present at that moment?” If the answer is the Spring proxy and the intended caller, you can reason about the annotation. If either answer is unclear, trace the invocation before adding more rules.

**Key points**
- Make every adapter call the same protected command through its managed bean.
- Test authorization outcomes and state changes separately.
- Recheck the proxy boundary and caller identity whenever you add a new entry point.
