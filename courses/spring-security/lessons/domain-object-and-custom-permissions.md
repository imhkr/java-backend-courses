# Domain Object and Custom Permissions

Maya and Ben both have the `invoice:read` authority, a capability recorded on their signed-in identities. Maya can open invoice `42`, which she owns. Ben, who works for another tenant, changes the number in his browser from `41` to `42`. The application returns Maya’s invoice because it checks the capability but never checks which invoice Ben requested.

Invoice `42` is a domain object: a record the business cares about. The missing rule is about that record, not about the URL or the general ability to read invoices. Even if both users work for the same tenant, Ben should see Maya’s invoice only if she has shared it with him.

The team moves the rule into the service that reads invoices. It uses Spring Security’s `hasPermission` expression to ask the same question at each protected entry point: can this caller read this invoice? The rule checks tenant membership before it considers ownership or an explicit grant.

In the same-tenant scenario, Maya shares the invoice with Ben. Later, a finance administrator revokes that grant while one of Ben’s requests is in flight. The team learns that a check before a method runs is not the same as a check in the database statement that returns the data. They keep the service rule and make the sensitive query apply the rule again when it reads the invoice.

**Domain-object authorization is the decision to allow or deny a specific caller’s action on a specific business record, using the caller’s identity and the record’s access rules.**

## From Capabilities to Record Rules

An authority such as `invoice:read` answers whether a caller can use the invoice-reading feature at all. A permission answers whether that caller can perform an action on one target. The target in this lesson is identified by the type name `Invoice` and a numeric ID. A grant is a stored entry that lets a named user read one invoice they do not own.

The application serves multiple tenants, meaning separate customers whose data must remain isolated. Our rule is: the caller must have `invoice:read`, the invoice must belong to the caller’s tenant, and the caller must either own the invoice or have a read grant. A grant cannot cross the tenant boundary. Even if invoice IDs are globally unique, an ID only locates a record; it does not authorize access.

```mermaid
flowchart TD
    A["Read invoice"] --> B["Read authority present"]
    B -->|No| D["Deny"]
    B -->|Yes| C["Invoice exists in caller tenant"]
    C -->|No| D
    C -->|Yes| E["Owner or read grant"]
    E -->|No| D
    E -->|Yes| F["Allow"]
```
1. **Read invoice** starts with a signed-in caller and the requested invoice ID.
2. **Read authority present** checks the caller’s general capability. No goes to **Deny** without looking up the invoice. Yes moves to **Invoice exists in caller tenant**.
3. **Invoice exists in caller tenant** excludes records in other tenants. A missing record and a record outside the caller’s tenant both go to **Deny**. A matching record goes to **Owner or read grant**.
4. **Owner or read grant** checks the caller’s relationship to that invoice. Without either relationship, the decision is **Deny**. With either one, it is **Allow**.

The rollout starts by replacing checks like the one in `CapabilityOnlyInvoiceReader`:

```java
package com.example.invoice;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.stereotype.Service;

@Service
public class CapabilityOnlyInvoiceReader {

    private final InvoiceAccessStore invoices;

    public CapabilityOnlyInvoiceReader(InvoiceAccessStore invoices) {
        this.invoices = invoices;
    }

    @PreAuthorize("hasAuthority('invoice:read')") // Says nothing about invoiceId.
    public Invoice read(long invoiceId) {
        return invoices.findById(invoiceId).orElseThrow(InvoiceNotFoundException::new);
    }
}
```

If Ben has `invoice:read`, `read(42)` returns Maya’s record. The annotation runs correctly; it just answers the wrong question. Use this class to recognize the failure, not as a second reader to register in the finished application.

Decide up front whether callers may learn that an invoice exists. For an authenticated caller who fails the method check, this example treats a missing ID, a different tenant, and a missing grant alike: the method is denied before it reads the invoice body. An HTTP API can expose that as a generic `403`, or deliberately use `404` for concealed resources. Choose one contract for those cases and test it. Returning `404` only for nonexistent IDs and `403` for existing but forbidden ones reveals which IDs are real.

**Key points**
- An authority opens a feature; a domain permission opens a particular record.
- Check tenant membership before treating ownership or a grant as sufficient.
- Make the external response consistent when record existence is sensitive.

## Implementing `hasPermission`

A `PermissionEvaluator` is Spring Security’s extension point for answering a `hasPermission` question. It implements two forms. `hasPermission(target, action)` passes an object the application already has. `hasPermission(id, type, action)` passes an identifier and a type label. Use the second form here: the service receives an ID, and there is no reason to load invoice details before deciding whether the caller may see them.

The caller’s tenant and user IDs must come from authentication, not from a request parameter or a header that clients can set. In this example, the authentication setup supplies an `InvoicePrincipal` as `Authentication.getPrincipal()` and assigns the `invoice:read` authority to the `Authentication`. `InvoicePrincipal` implements Java’s `Principal` interface so Spring Security can use its `getName()` when it needs a principal name. The application uses the tenant and user IDs, not the display name, for authorization.

```java
package com.example.invoice;

import java.security.Principal;
import java.util.Objects;

public record InvoicePrincipal(String tenantId, String userId) implements Principal {

    public InvoicePrincipal {
        Objects.requireNonNull(tenantId, "tenantId");
        Objects.requireNonNull(userId, "userId");
    }

    @Override
    public String getName() {
        return userId;
    }
}
```

```mermaid
flowchart LR
    A["InvoiceReader"] -->|"ID, type, action"| B["Permission expression"]
    B -->|"Authentication, invoice ID, target type, action"| C["InvoicePermissionEvaluator"]
    C -->|"Tenant, user, invoice"| D["InvoiceAccessStore"]
    D -->|"True or false"| C
    C -->|"Allow or deny"| B
```
1. **InvoiceReader** declares the required ID, type, and action in an annotation. The declaration is evaluated before the method body runs.
2. **Permission expression** combines those inputs with the authenticated caller and passes them to **InvoicePermissionEvaluator**.
3. **InvoicePermissionEvaluator** validates the action, target type, caller, and feature authority before asking **InvoiceAccessStore** about the tenant, user, and invoice.
4. **InvoiceAccessStore** returns true or false based on stored ownership and grants. **InvoicePermissionEvaluator** returns that decision to **Permission expression**, which determines whether the method can run.

The store contract distinguishes an existence check from a read that applies the same rule. The existence check can stay small. The scoped read returns the actual record only if it still qualifies at the time of the query.

```java
package com.example.invoice;

public record Invoice(long id, String tenantId, String ownerId, String description) {
}
```

```java
package com.example.invoice;

import java.util.Optional;

public interface InvoiceAccessStore {

    boolean canRead(long invoiceId, String tenantId, String userId);

    Optional<Invoice> findReadableById(long invoiceId, String tenantId, String userId);

    Optional<Invoice> findById(long invoiceId);
}
```

```java
package com.example.invoice;

public final class InvoiceNotFoundException extends RuntimeException {

    public InvoiceNotFoundException() {
        super("Invoice not found");
    }
}
```

Install the evaluator on the method expression handler, the Spring Security component that prepares and evaluates expressions such as `hasPermission`. Just registering an evaluator as a bean is not the wiring this example relies on. The handler explicitly receives it. `@EnableMethodSecurity` enables the infrastructure that applies `@PreAuthorize`.

```java
package com.example.invoice;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.access.expression.method.DefaultMethodSecurityExpressionHandler;
import org.springframework.security.access.expression.method.MethodSecurityExpressionHandler;
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity;

@Configuration(proxyBeanMethods = false)
@EnableMethodSecurity
public class InvoicePermissionConfiguration {

    @Bean
    static MethodSecurityExpressionHandler methodSecurityExpressionHandler(
            InvoiceAccessStore invoices) {
        var handler = new DefaultMethodSecurityExpressionHandler();
        handler.setPermissionEvaluator(new InvoicePermissionEvaluator(invoices));
        return handler;
    }
}
```

The evaluator denies unrecognized inputs. In particular, it does not guess the tenant from the invoice or treat a string containing digits as a numeric identifier. The object overload denies because this application has not defined a contract for passing invoice objects. An object could have come from an earlier query or contain stale ownership data; its presence is not proof of access.

```java
package com.example.invoice;

import java.io.Serializable;

import org.springframework.security.access.PermissionEvaluator;
import org.springframework.security.authentication.AnonymousAuthenticationToken;
import org.springframework.security.core.Authentication;

public final class InvoicePermissionEvaluator implements PermissionEvaluator {

    private final InvoiceAccessStore invoices;

    public InvoicePermissionEvaluator(InvoiceAccessStore invoices) {
        this.invoices = invoices;
    }

    @Override
    public boolean hasPermission(
            Authentication authentication, Object target, Object permission) {
        return false;
    }

    @Override
    public boolean hasPermission(
            Authentication authentication,
            Serializable targetId,
            String targetType,
            Object permission) {

        if (!"Invoice".equals(targetType)
                || !"read".equals(permission)
                || !(targetId instanceof Long invoiceId)
                || invoiceId <= 0
                || authentication == null
                || !authentication.isAuthenticated()
                || authentication instanceof AnonymousAuthenticationToken
                || !(authentication.getPrincipal() instanceof InvoicePrincipal caller)) {
            return false;
        }

        boolean hasReadAuthority = authentication.getAuthorities().stream()
                .anyMatch(authority -> "invoice:read".equals(authority.getAuthority()));
        return hasReadAuthority
                && invoices.canRead(invoiceId, caller.tenantId(), caller.userId());
    }
}
```

`#p0` is Spring’s expression alias for the first method argument. It works without relying on a retained Java parameter name, but it makes argument order part of the security contract. If you reorder parameters, revisit the annotation. Inside the method, `SecurityContextHolder` supplies the same caller on the request thread. The method returns the invoice only through the scoped query; it never falls back to an unscoped lookup.

```java
package com.example.invoice;

import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Service;

@Service
public class InvoiceReader {

    private final InvoiceAccessStore invoices;

    public InvoiceReader(InvoiceAccessStore invoices) {
        this.invoices = invoices;
    }

    @PreAuthorize("hasPermission(#p0, 'Invoice', 'read')")
    public Invoice read(long invoiceId) {
        var authentication = SecurityContextHolder.getContext().getAuthentication();
        if (authentication == null
                || !(authentication.getPrincipal() instanceof InvoicePrincipal caller)) {
            throw new AccessDeniedException("Invoice access denied");
        }

        return invoices.findReadableById(invoiceId, caller.tenantId(), caller.userId())
                .orElseThrow(() -> new AccessDeniedException("Invoice access denied"));
    }
}
```

The empty-result case matters even after permission succeeds. A concurrent deletion, ownership transfer, or grant revocation can make the invoice unreadable between the two statements. Treat that read as denied rather than returning data from an unscoped query. An infrastructure failure is different: let a failed permission lookup stop the call, and handle it as a service failure instead of labeling it a missing grant.

**Key points**
- Use the ID overload when you can decide access without fetching the record body.
- Wire the evaluator explicitly and deny unknown caller types, actions, and targets.
- Check the record again in the data read when a concurrent access change matters.

## Under the Hood

### Startup: Spring Prepares an Intercepted Service

A pointcut advisor pairs a rule for selecting method executions with advice. The `@PreAuthorize` advisor applies its authorization advice before the selected method body runs. `@EnableMethodSecurity` imports Spring Security’s method-authorization configuration. For `@PreAuthorize`, that configuration supplies an advisor backed by `AuthorizationManagerBeforeMethodInterceptor`; the decision logic for the annotation is in `PreAuthorizeAuthorizationManager`. The method expression handler is shared infrastructure. Declaring its `@Bean` method `static` lets Spring create the handler without first instantiating the enclosing configuration object.

A proxy is an object that sits between the caller and the actual service. When the container creates the `InvoiceReader` bean, Spring’s auto-proxy infrastructure finds the applicable advisor and exposes a proxy. This service has no interface, so Spring uses a class-based proxy, a subclass that intercepts overridable methods. Consumers that inject `InvoiceReader` receive that proxy. The database does not acquire one row-level rule per invoice at startup; the advisor selects methods, and the record decision is made on each call.

### Runtime: The Advisor Makes the Decision

```mermaid
sequenceDiagram
    participant Call as Caller
    participant Gate as Proxy and interceptor
    participant Rule as Manager and expression
    participant Eval as Evaluator
    participant Data as Store
    Call->>Gate: read 42
    Gate->>Rule: Authorize method call
    Rule->>Eval: Caller, 42, Invoice, read
    opt Valid target and caller with read authority
        Eval->>Data: Check scoped access
        Data-->>Eval: Access result
    end
    Eval-->>Rule: Permission result
    Rule-->>Gate: Authorization result
    alt Granted
        Gate->>InvoiceReader: Invoke target read(42)
        InvoiceReader->>Data: Read within scope
        Data-->>InvoiceReader: Invoice or empty
        InvoiceReader-->>Gate: Return invoice or throw AccessDeniedException
        Gate-->>Call: Return invoice or propagate AccessDeniedException
    else Denied by expression
        Gate-->>Call: Throw AuthorizationDeniedException
    end
```
1. **Caller** invokes `read(42)` on **Proxy and interceptor**. The proxy intercepts the call before the target method body starts.
2. **Proxy and interceptor** asks **Manager and expression** to authorize the method call. It supplies the method invocation and a supplier, an object that can retrieve the current authentication when needed.
3. **Manager and expression** resolves the `@PreAuthorize` expression, binds `#p0` to `42`, and calls **Evaluator** with the caller, ID, type `Invoice`, and action `read`.
4. **Evaluator** checks the inputs and feature authority. For a supported caller, it asks **Store** for scoped access. **Store** returns an access result without returning invoice details.
5. **Evaluator** returns the permission result to **Manager and expression**. **Manager and expression** returns the authorization result to **Proxy and interceptor**.
6. If granted, **Proxy and interceptor** proceeds to the `InvoiceReader` target. That target asks **Store** to read within scope. **Store** returns the invoice or an empty result. **Caller** receives the invoice or a denial if the record no longer qualifies.
7. If denied, **Proxy and interceptor** throws a denial to **Caller** without invoking the target or running the invoice read.

`AuthorizationManagerBeforeMethodInterceptor` hands the invocation to `PreAuthorizeAuthorizationManager`. The invocation carries the method, its arguments, and its target. The manager resolves the annotation and uses Spring Expression Language, or SpEL, to evaluate it. The parsed annotation expression is cached with its method metadata: a cached expression saves parsing work, but it does not cache whether Ben may read invoice `42`.

`DefaultMethodSecurityExpressionHandler` creates an evaluation context for the current invocation. The context binds argument aliases such as `#p0` and holds the expression root, the object that supplies functions such as `hasPermission`. `SecurityExpressionRoot` implements those functions. The three-argument form delegates to `PermissionEvaluator.hasPermission(Authentication, Serializable, String, Object)`. This is where the expression’s string labels become inputs to application code. Spring Security does not infer a link between `"Invoice"` and a Java class or a database table.

In a normal synchronous servlet request, the current `Authentication` is available through `SecurityContextHolder` on the request thread. The interceptor supplies access to that authentication to the manager; the evaluation, permission query, and target method all run on that thread in this example. No new thread is created for the check. A slow database lookup therefore delays the original request. If you move the call to an executor, do not assume its worker thread has the caller’s security context. Decide explicitly which identity the work uses and how that identity reaches the worker.

When the expression denies access, the interceptor’s default behavior is to throw `AuthorizationDeniedException`, a subtype of `AccessDeniedException`. In a servlet request handled by Spring Security, an uncaught access denial for an authenticated caller can become an HTTP `403` through the configured access-denied handler. A scheduled task or a direct bean test has no HTTP response: it sees the exception. Neither the evaluator nor SpEL chooses the HTTP status.

### See It Yourself

Set a breakpoint at `InvoicePermissionEvaluator.hasPermission` in the ID overload and another at the first line of `InvoiceReader.read`. Through the injected bean, make a call for Maya’s invoice as Maya, then the same call as Ben without a grant. Both calls reach the evaluator with ID `42`; only Maya’s reaches the second breakpoint. If the evaluator never runs, check that the caller holds the Spring-managed bean and that the custom expression handler is registered.

Step into `DefaultMethodSecurityExpressionHandler.createEvaluationContext` to inspect the method invocation, then into `SecurityExpressionRoot.hasPermission` to see the delegation. For a granted read, stepping through the store should show two database operations: the existence check followed by the scoped record read. For a caller missing `invoice:read`, it should show neither.

**Key points**
- Spring builds the advisor and proxy at startup; the permission decision runs for each invocation.
- The method expression binds arguments and delegates the application rule to `PermissionEvaluator`.
- A denial before invocation prevents the method body from running, but checking access still costs request time.

## Keeping the Rule Correct Under Load

A check-then-read gap is the interval between proving access and using that proof. Suppose Ben has a grant when the evaluator checks, then another transaction deletes that grant and commits. A subsequent `SELECT` by invoice ID alone would still return the invoice. The safe read applies the permission predicate in the same SQL statement that returns the data.

```mermaid
sequenceDiagram
    participant Read as Read request
    participant Admin as Administrator
    participant Db as PostgreSQL
    Note over Read,Db: Ben is a same-tenant grantee, not the owner. Reads use READ COMMITTED.
    Read->>Db: Check scoped access for Ben to invoice 42
    Db-->>Read: Access allowed via grant
    Admin->>Db: Delete grant and commit
    Read->>Db: Select with access predicate
    Db-->>Read: No matching row
```
1. **Read request** asks **PostgreSQL** whether Ben may see invoice `42`. **PostgreSQL** finds his grant in the check statement’s view of the data.
2. **Administrator** deletes Ben’s grant and commits the change in **PostgreSQL** before the record read begins.
3. **Read request** selects the invoice with the access predicate. At PostgreSQL’s `READ COMMITTED` isolation level, this statement sees the committed deletion even if the previous statement saw the grant.
4. **PostgreSQL** returns no matching row because Ben is neither the owner nor a grantee in this statement’s view. The service denies access rather than returning the invoice.

Here is the wrong follow-up query. The `?` is a bound JDBC parameter, not text interpolated into the SQL.

```sql
SELECT id, tenant_id, owner_id, description
FROM invoice
WHERE id = ?; -- Ignores tenant, ownership, and grants.
```

The schema models grants separately. Its foreign key requires the grant to refer to an invoice in the same tenant. The grant’s primary key also supports the lookup by tenant, invoice, and user.

```sql
CREATE TABLE invoice (
    id bigint PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_id text NOT NULL,
    description text NOT NULL,
    UNIQUE (tenant_id, id)
);

CREATE TABLE invoice_read_grant (
    tenant_id text NOT NULL,
    invoice_id bigint NOT NULL,
    user_id text NOT NULL,
    PRIMARY KEY (tenant_id, invoice_id, user_id),
    FOREIGN KEY (tenant_id, invoice_id)
        REFERENCES invoice (tenant_id, id) ON DELETE CASCADE
);
```

Use the JDBC starter alongside Spring Security for this implementation. `JdbcClient` binds parameters and executes the statements; Boot can supply it when the application’s JDBC data source is configured. The existence check and the scoped read share a predicate so changing the database rule changes both paths. The unscoped query implements the earlier counterexample; remove it and its interface method from the production version if no explicitly authorized internal use needs it.

```java
package com.example.invoice;

import java.util.Optional;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class JdbcInvoiceAccessStore implements InvoiceAccessStore {

    private static final String READ_SCOPE = """
            FROM invoice i
            WHERE i.id = :invoiceId
              AND i.tenant_id = :tenantId
              AND (i.owner_id = :userId OR EXISTS (
                  SELECT 1
                  FROM invoice_read_grant g
                  WHERE g.tenant_id = i.tenant_id
                    AND g.invoice_id = i.id
                    AND g.user_id = :userId
              ))
            """;

    private final JdbcClient jdbc;

    public JdbcInvoiceAccessStore(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public boolean canRead(long invoiceId, String tenantId, String userId) {
        return Boolean.TRUE.equals(scoped(
                "SELECT EXISTS (" + READ_SCOPE_QUERY + ")",
                invoiceId, tenantId, userId).query(Boolean.class).single());
    }

    @Override
    public Optional<Invoice> findReadableById(
            long invoiceId, String tenantId, String userId) {
        return mapInvoice(scoped(
                "SELECT i.id, i.tenant_id, i.owner_id, i.description " + READ_SCOPE,
                invoiceId, tenantId, userId)); // Enforces access in the data read.
    }

    @Override
    public Optional<Invoice> findById(long invoiceId) {
        return mapInvoice(jdbc.sql("""
                SELECT id, tenant_id, owner_id, description
                FROM invoice
                WHERE id = :invoiceId
                """).param("invoiceId", invoiceId));
    }

    private static final String READ_SCOPE_QUERY = "SELECT 1 " + READ_SCOPE;

    private JdbcClient.StatementSpec scoped(
            String sql, long invoiceId, String tenantId, String userId) {
        return jdbc.sql(sql)
                .param("invoiceId", invoiceId)
                .param("tenantId", tenantId)
                .param("userId", userId);
    }

    private Optional<Invoice> mapInvoice(JdbcClient.StatementSpec statement) {
        return statement.query((result, rowNumber) -> new Invoice(
                result.getLong("id"),
                result.getString("tenant_id"),
                result.getString("owner_id"),
                result.getString("description"))).optional();
    }
}
```

A scoped read establishes access at the database statement’s view of the data, not at the moment the last response byte reaches the client. If the revocation commits after that statement begins, the read can still succeed. A long-running transaction at `REPEATABLE READ` can keep seeing a grant from its earlier snapshot, the transaction’s fixed view of committed data. If the business needs stronger ordering between revocations and reads, define the point at which revocation takes effect and design explicit coordination for it. A method annotation is not such coordination.

The two-query design buys a service-boundary check at the cost of a second database operation on granted reads. Each operation needs a database connection; under load, the pool of reusable connections can fill, and request threads then wait to acquire one. Measure both lookup latency and pool wait time before adding a permission cache. For a high-volume reader that always uses a scoped query, a coarse method check plus one scoped query can be simpler. Keep `hasPermission` where an explicit decision at the boundary is useful, such as before invoking several components that cannot each express the rule in one query.

Do not apply the single-record evaluator to each result in a list. A page of 50 candidates could turn one query into 51, and filtering after the page is selected gives the wrong page boundaries and possibly the wrong count. Apply the tenant and owner-or-grant condition in the list query before ordering and pagination select a page. If you later cache decisions, account for both tenant and caller in the key and make the revocation window explicit. A stale allow can keep the cached check passing until the entry is invalidated or expires, but the scoped query can still deny the read based on the data visible to its statement.

**Key points**
- Use one statement to read data and enforce the access rule for that read.
- Define revocation guarantees in terms of what concurrent statements can see.
- Scope list queries before pagination, and measure database cost before caching decisions.

## What Domain-Object Authorization Is NOT

```mermaid
flowchart LR
    A["Who is calling"] --> B["Authentication"]
    C["Can they read this invoice"] --> D["Domain permission"]
    E["Which invoices belong on this page"] --> F["Scoped query"]
    G["Where are grants stored"] --> H["Grant storage"]
```
1. **Who is calling** is answered by **Authentication**, which establishes a trusted identity before the permission rule uses it.
2. **Can they read this invoice** is answered by **Domain permission**, which evaluates that identity against the requested record and action.
3. **Which invoices belong on this page** is answered by **Scoped query**, which restricts the result set before selecting the page.
4. **Where are grants stored** is answered by **Grant storage**, which supplies facts to the rule but does not execute the rule by itself.

### Not a Substitute for Authentication

`hasPermission` does not authenticate a caller. The evaluator uses an identity that authentication already established. A tenant ID from a request header is not interchangeable with the tenant ID in `InvoicePrincipal`. Passing the wrong identity source into a correctly written SQL predicate still enforces the wrong boundary. The evaluator also denies an unexpected principal type: a stock test identity does not stand in for the application’s tenant-aware identity unless the test deliberately adapts it.

### Not a Way Around the Proxy

A call from one method to another on the same service instance is a self-invocation. It does not pass through the external proxy, so the inner method’s `@PreAuthorize` advice does not run. For a class-based proxy, a `final` method also cannot be advised; a `final` target class cannot be subclassed, so creating the required proxy fails. Keep protected methods overridable and call them through the Spring-managed bean.

```java
package com.example.invoice;

import org.springframework.security.access.prepost.PreAuthorize;

public class SelfCallingInvoiceReader {

    private final InvoiceAccessStore invoices;

    public SelfCallingInvoiceReader(InvoiceAccessStore invoices) {
        this.invoices = invoices;
    }

    public Invoice preview(long invoiceId) {
        return read(invoiceId); // Self-invocation bypasses the advice on read.
    }

    @PreAuthorize("hasPermission(#p0, 'Invoice', 'read')")
    public Invoice read(long invoiceId) {
        return invoices.findById(invoiceId).orElseThrow(InvoiceNotFoundException::new);
    }
}
```

```java
package com.example.invoice;

import org.springframework.stereotype.Service;

@Service
public class InvoicePreviewService {

    private final InvoiceReader reader;

    public InvoicePreviewService(InvoiceReader reader) {
        this.reader = reader;
    }

    public String preview(long invoiceId) {
        return reader.read(invoiceId).description(); // Calls the injected proxy.
    }
}
```

The bad example also uses an unscoped lookup to show the consequence of missing the proxy. The good example puts the boundary on a separate bean and uses the scoped read, so the annotation and database rule both apply. Returning a single field, such as the description, does not make a preview public.

### Not a Requirement to Adopt an ACL Framework

An access control list, or ACL, is a collection of entries that associate a resource with identities and allowed actions. The `invoice_read_grant` table is enough for this invoice rule. `hasPermission` does not require Spring Security’s ACL module; it calls the evaluator you configure, regardless of how you store grants. Consider a more general ACL model only when the application actually needs reusable permission structures, such as several resource types with shared rules for inherited grants. That flexibility costs more schema, query, and operational complexity than a targeted table.

**Key points**
- Authentication supplies trusted identity; domain authorization uses it to decide access.
- Proxy boundaries matter: self-invocation and final methods do not run the advice.
- `PermissionEvaluator` is an extension point, not a commitment to a grant-storage framework.

## Putting It All Together

Test the decision at the boundary callers use, not just as a boolean in isolation. An evaluator unit test can confirm that unsupported actions return false and that a missing feature authority skips the database. It cannot catch a missing advisor, an expression bound to the wrong parameter, or a service call that bypasses the proxy. A test against the injected service can catch those failures.

```mermaid
flowchart LR
    A["Tenant-aware test caller"] --> B["Injected InvoiceReader"]
    B --> C["Permission check"]
    C -->|Granted| D["Scoped read"]
    C -->|Denied| E["No read assertion"]
    D -->|Invoice returned| F["Invoice assertion"]
    D -->|Empty result| G["Denial and no-fallback assertions"]
```
1. **Tenant-aware test caller** supplies an `Authentication` with a real `InvoicePrincipal` for the example and the `invoice:read` authority.
2. **Injected InvoiceReader** is the managed bean. Calling it exercises **Permission check** rather than only invoking the Java method body.
3. If **Permission check** grants access, **Scoped read** runs. **Invoice assertion** verifies the returned record when a row qualifies; **Denial and no-fallback assertions** verify denial without an unscoped lookup when no row qualifies.
4. If **Permission check** denies access, **No read assertion** verifies that the exception propagates and that the scoped data read never runs.

This Spring context test uses a mocked store to isolate expression and proxy wiring. It sets the security context explicitly so the test has the tenant-aware principal the evaluator expects, and clears that context after each case so a later test does not inherit Ben’s identity.

```java
package com.example.invoice;

import java.util.List;
import java.util.Optional;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.junit.jupiter.SpringJUnitConfig;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

@SpringJUnitConfig(classes = {
        InvoicePermissionConfiguration.class, InvoiceReader.class
})
class InvoiceReaderTest {

    @Autowired
    InvoiceReader reader;

    @MockitoBean
    InvoiceAccessStore invoices;

    @BeforeEach
    void signIn() {
        var context = SecurityContextHolder.createEmptyContext();
        context.setAuthentication(UsernamePasswordAuthenticationToken.authenticated(
                new InvoicePrincipal("north", "ben"),
                null,
                List.of(new SimpleGrantedAuthority("invoice:read"))));
        SecurityContextHolder.setContext(context);
    }

    @AfterEach
    void clearIdentity() {
        SecurityContextHolder.clearContext();
    }

    @Test
    void deniesBeforeReadingInvoiceDetails() {
        when(invoices.canRead(42L, "north", "ben")).thenReturn(false);

        assertThrows(AccessDeniedException.class, () -> reader.read(42L));

        verify(invoices).canRead(42L, "north", "ben");
        org.mockito.Mockito.verifyNoMoreInteractions(invoices);
    }

    @Test
    void returnsTheScopedInvoiceWhenPermissionIsGranted() {
        var invoice = new Invoice(42L, "north", "maya", "December hosting");
        when(invoices.canRead(42L, "north", "ben")).thenReturn(true);
        when(invoices.findReadableById(42L, "north", "ben"))
                .thenReturn(Optional.of(invoice));

        assertEquals(invoice, reader.read(42L));
    }

    @Test
    void deniesWhenTheScopedReadNoLongerFindsTheInvoice() {
        when(invoices.canRead(42L, "north", "ben")).thenReturn(true);
        when(invoices.findReadableById(42L, "north", "ben"))
                .thenReturn(Optional.empty());

        assertThrows(AccessDeniedException.class, () -> reader.read(42L));
        verify(invoices).findReadableById(42L, "north", "ben");
        verify(invoices, never()).findById(org.mockito.ArgumentMatchers.anyLong());
    }
}
```

The mock proves the service asks the right questions; it does not prove the database answers them correctly. Test the store with PostgreSQL using fixtures for the owner, a grantee, a same-tenant user without a grant, and a user in another tenant with the same user ID as the grantee. To verify the revocation case without a timing-dependent test, run a successful permission check, commit the grant deletion, then run the scoped read and assert that it returns empty. At the API boundary, test that missing and forbidden invoices produce the response contract you chose.

Return to the original request. Ben’s `invoice:read` authority still lets him use the invoice feature. The tenant and grant rules decide whether he gets invoice `42`. Changing a number in the URL no longer changes what he is entitled to see.

**Key points**
- Test the injected service to verify that the permission advice actually runs.
- Test real SQL for ownership, grants, tenant isolation, and revocation.
- Keep the read scoped even after the caller passes the service-boundary check.
