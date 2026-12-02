# Multi-Tenancy

Acme and Globex buy subscriptions to the same invoice application. Each company is a *tenant*: a customer organization whose users share access to its data. Both companies issue an invoice numbered `2026-0042`. That number is unique within a company, not across the application.

The first implementation adds `tenant_id` to `invoice` and tells every developer to include it in every query. The invoice screen gets it right. Six months later, a CSV export searches by invoice number alone. Acme’s export contains a Globex row. The schema recorded who owned each row, but nothing required the export to respect that ownership.

The team moves tenant selection to the start of each unit of work. The application authenticates the caller, verifies their membership in the requested tenant, and opens Hibernate’s working context, called a *session*, for that tenant. Normal invoice queries no longer depend on each developer remembering the same predicate.

That change closes one gap, not all of them. The CSV export still needs attention if it uses handwritten SQL. A nightly job has no web request to supply a tenant. And when Globex starts a million-row import, Acme can still feel the effects if both companies share a database.

**Multi-tenancy is a design in which one application serves multiple customer organizations and uses a verified tenant identity to determine which data each operation may access.**

## Choose the Isolation Boundary

An *isolation boundary* is the mechanism that separates one tenant’s data from another’s. Choose it before choosing a Hibernate annotation. The decision determines what you migrate, what you can restore independently, and what resources tenants share.

```mermaid
flowchart TD
    A["Verified tenant"] --> B["Shared tables"]
    A --> C["Schema per tenant"]
    A --> D["Database per tenant"]
    B --> E["Tenant column"]
    C --> F["Tenant schema"]
    D --> G["Tenant connection"]
```
1. **Verified tenant** is the customer organization the caller is allowed to act for. All three designs need this decision before they access tenant data.
2. **Shared tables** put all tenants’ invoices in one table. A **Tenant column** identifies the owner of each row and is used to restrict reads and writes.
3. **Schema per tenant** gives each tenant a separate namespace within one database. A **Tenant schema** determines which tenant’s `invoice` table an unqualified name resolves to.
4. **Database per tenant** stores each tenant’s tables in a separate database. A **Tenant connection** goes to the selected database and, ideally, uses credentials that cannot access the others.

With **shared tables**, one migration changes the table for everyone, and one connection pool can serve everyone. A connection pool keeps a bounded set of database connections available for reuse. The trade-off is that your queries, keys, and constraints must agree on row ownership. Restoring just Globex usually means restoring a backup to a separate environment, extracting Globex’s rows, and reconciling them with production. A full database restore would rewind Acme too.

With **schema per tenant**, the same mappings can target tables with identical names in different namespaces. You now have a migration to run for each schema, and schemas may be at different versions during a rollout. If you reuse a pool, the application must select the schema on checkout and restore known connection state before returning it. A schema name is not an access-control mechanism: a database role with grants on every schema can still query another schema by its qualified name.

With **database per tenant**, Hibernate supports selecting connections for a session’s tenant through `MultiTenantConnectionProvider`. This can make tenant-specific credentials and recovery easier, but a database is not necessarily its own server or backup unit. Tenants on the same PostgreSQL cluster still share resources; check what your backup system can actually restore. A pool per tenant can also consume your connection budget before the application sees much traffic.

Use shared tables in this lesson: Acme and Globex need the same invoice model, the same release schedule, and no separate database restore guarantee. In Hibernate, `@TenantId` maps the tenant column and supplies the tenant restriction for normal ORM access. An ORM, or *object-relational mapper*, translates operations on Java entities into operations on database rows.

**Key points**
- Choose the boundary based on access, recovery, and operational requirements, not annotation count.
- Shared tables minimize migration work but make row ownership part of every data-access path.
- Separate schemas or databases do not automatically provide separate compute, storage, or backups.

## Make the Tenant Part of the Session

The example uses `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver. Assume an existing login and membership check: a tenant slug in a URL or message is only a selector until that check succeeds. The entry point below receives the resulting verified tenant identifier. It is not an HTTP endpoint, and exposing it directly as one would skip the membership check.

```mermaid
flowchart LR
    A["Membership check"] --> B["InvoiceJob"]
    B --> C["TenantScope"]
    C --> D["InvoiceService transaction"]
    D --> E["Tenant-bound session"]
```
1. **Membership check** confirms that the authenticated caller or authorized job may act for the selected tenant.
2. **InvoiceJob** receives the verified identifier and wraps the entire operation, not just an individual query.
3. **TenantScope** binds the identifier to the current Java thread and removes it when the operation exits, including on exceptions.
4. **InvoiceService transaction** starts after the scope is bound. A transaction groups database operations so they can commit or roll back together.
5. The **Tenant-bound session** receives that identifier when Hibernate opens it. The session does not change tenants if the application’s surrounding context later changes.

`TenantScope` uses `ThreadLocal`, a JDK class that stores a value independently for each Java thread. The scope rejects nesting so this example cannot accidentally change tenants midway through a call. It also refuses to run without a tenant rather than choosing a default.

```java
package com.example.tenancy;

import java.util.Objects;
import java.util.function.Supplier;

public final class TenantScope {

    private static final ThreadLocal<String> CURRENT = new ThreadLocal<>();

    private TenantScope() {
    }

    public static <Result> Result call(String verifiedTenant, Supplier<Result> work) {
        Objects.requireNonNull(verifiedTenant, "Tenant is required");
        Objects.requireNonNull(work, "Work is required");
        if (verifiedTenant.isBlank()) {
            throw new IllegalArgumentException("Tenant must not be blank");
        }
        if (CURRENT.get() != null) {
            throw new IllegalStateException("Tenant scope is already active");
        }

        CURRENT.set(verifiedTenant);
        try {
            return work.get();
        } finally {
            CURRENT.remove(); // A worker thread may serve another tenant next.
        }
    }

    public static String requireTenant() {
        String tenant = CURRENT.get();
        if (tenant == null) {
            throw new IllegalStateException("No verified tenant in scope");
        }
        return tenant;
    }
}
```

`CurrentTenantIdentifierResolver` is Hibernate’s interface for obtaining the current tenant. Boot’s `HibernatePropertiesCustomizer` lets the application supply the resolver instance before building the JPA `EntityManagerFactory`, the object that creates JPA persistence contexts. Returning `true` from `validateExistingCurrentSessions()` requests a mismatch check when Hibernate’s current-session mechanism looks up an existing session. It does not cause Hibernate to recheck the thread’s tenant every time Spring uses a transaction-bound `EntityManager`.

```java
package com.example.tenancy;

import org.hibernate.cfg.MultiTenancySettings;
import org.hibernate.context.spi.CurrentTenantIdentifierResolver;
import org.springframework.boot.hibernate.autoconfigure.HibernatePropertiesCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class TenantHibernateConfiguration {

    @Bean
    CurrentTenantIdentifierResolver<String> tenantIdentifierResolver() {
        return new CurrentTenantIdentifierResolver<>() {
            @Override
            public String resolveCurrentTenantIdentifier() {
                return TenantScope.requireTenant();
            }

            @Override
            public boolean validateExistingCurrentSessions() {
                return true;
            }
        };
    }

    @Bean
    HibernatePropertiesCustomizer tenantHibernateProperties(
            CurrentTenantIdentifierResolver<String> resolver) {
        return properties ->
                properties.put(MultiTenancySettings.MULTI_TENANT_IDENTIFIER_RESOLVER, resolver);
    }
}
```

The entity has a globally unique UUID as its JPA identifier and a separate, tenant-local invoice number. It has no public setter or constructor parameter for `tenantId`. Hibernate assigns the tenant when persisting the entity; the caller supplies only the business data. The entity is not the place to accept a tenant from a request body.

```java
package com.example.tenancy;

import java.util.UUID;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import org.hibernate.annotations.TenantId;

@Entity
@Table(name = "invoice")
public class Invoice {

    @Id
    private UUID id;

    @TenantId
    @Column(name = "tenant_id", nullable = false, updatable = false)
    private String tenantId;

    @Column(name = "invoice_number", nullable = false)
    private String number;

    protected Invoice() {
    }

    public Invoice(String number) {
        this.id = UUID.randomUUID();
        this.number = number;
    }

    public UUID id() {
        return id;
    }
}
```

The migration makes the uniqueness rule explicit: Acme cannot create `2026-0042` twice, but Globex can use the same number. Apply this DDL through your usual migration process, using a deployment role rather than giving the application permission to change the schema.

```sql
create table invoice (
    id uuid primary key,
    tenant_id text not null,
    invoice_number text not null,
    constraint invoice_tenant_number_uk unique (tenant_id, invoice_number)
);
```

`InvoiceService` is a Spring bean. Its public methods are called through a *proxy*, an object Spring puts in front of the service to start and finish transactions. `EntityManager` is JPA’s interface for managing entities and executing queries. The service returns identifiers, not managed entities, so callers do not need a session after the transaction finishes.

```java
package com.example.tenancy;

import java.util.List;
import java.util.UUID;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class InvoiceService {

    private final EntityManager entityManager;

    public InvoiceService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public UUID issue(String number) {
        Invoice invoice = new Invoice(number);
        entityManager.persist(invoice);
        return invoice.id();
    }

    @Transactional(readOnly = true)
    public List<UUID> findIds(String number) {
        return entityManager.createQuery("""
                select invoice.id from Invoice invoice
                where invoice.number = :number
                """, UUID.class)
                .setParameter("number", number)
                .getResultList();
    }
}
```

Call the service from a separate bean so the scope wraps the proxied call, including transaction completion. `InvoiceJob` is deliberately not transactional. Binding a tenant inside `issue()` would be too late: the transaction interceptor can open the persistence context before the method body runs.

```java
package com.example.tenancy;

import java.util.List;
import java.util.UUID;

import org.springframework.stereotype.Component;

@Component
public class InvoiceJob {

    private final InvoiceService service;

    public InvoiceJob(InvoiceService service) {
        this.service = service;
    }

    public UUID issueFor(String verifiedTenant, String number) {
        return TenantScope.call(verifiedTenant, () -> service.issue(number));
    }

    public List<UUID> findFor(String verifiedTenant, String number) {
        return TenantScope.call(verifiedTenant, () -> service.findIds(number));
    }
}
```

In a Boot MVC application, configure `application.yml` so a request does not open an `EntityManager` outside the service boundary. `ddl-auto: validate` asks Hibernate to check the deployed schema, not create or migrate it. It is not a test of your tenant access rules.

```yaml
spring:
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
```

**Key points**
- Verify membership before opening the transaction, and keep the tenant fixed until the transaction ends.
- Use `@TenantId` for row ownership and database constraints for tenant-local business rules.
- Fail when the tenant is missing. A default tenant turns a setup error into a data-access decision.

## Under the Hood

There are two separate timelines. At startup, Boot applies the customizer, and Hibernate builds a `SessionFactory`, its factory for sessions. The factory holds the invoice mapping: table name, identifier, business attributes, and the `@TenantId` attribute. Hibernate registers tenant partitioning as an internal filter. A *filter* is a restriction Hibernate can add when it translates a mapped operation into SQL. This configuration is shared; Hibernate does not enroll every customer or create a session for each tenant at startup.

At runtime, assume `InvoiceJob.findFor("acme", "2026-0042")` is called with no existing transaction or prebound `EntityManager`. This sequence runs on the same application thread. Hibernate reaches PostgreSQL through JDBC.

```mermaid
sequenceDiagram
    participant Scope as Tenant scope
    participant Proxy as Spring proxy
    participant Tx as JpaTransactionManager
    participant Factory as Session factory
    participant Resolver as Tenant resolver
    participant Service as InvoiceService
    participant Session as Hibernate session / EntityManager
    participant DB as PostgreSQL
    Scope->>Scope: Bind acme
    Scope->>Proxy: Call findIds
    Proxy->>Tx: Start transaction
    Tx->>Factory: Request new EntityManager
    Factory->>Resolver: Resolve current tenant
    Resolver-->>Factory: acme
    Factory-->>Tx: Return EntityManager bound to acme
    Tx->>Session: Begin JPA transaction
    Tx->>Tx: Bind EntityManager to thread
    Tx-->>Proxy: Transaction ready
    Proxy->>Service: Invoke findIds
    Service->>Session: Run JPQL via injected EntityManager
    Session->>DB: Execute SQL with invoice number and tenant parameters
    DB-->>Session: Matching Acme invoice IDs
    Session-->>Service: UUID list
    Service-->>Proxy: Return UUID list
    Proxy->>Tx: Complete transaction
    Tx->>Session: Commit and close EntityManager
    Tx-->>Proxy: Transaction complete
    Proxy-->>Scope: Return UUID list
    Scope->>Scope: Clear tenant in finally
```
1. **Tenant scope** binds `acme` before calling **Spring proxy**.
2. `TransactionInterceptor` asks **JpaTransactionManager** for a transaction. The manager requests a new `EntityManager` from the **Session factory**.
3. During session creation, **Tenant resolver** reads `acme` from `TenantScope`. It does not query the database or authorize the caller.
4. Hibernate stores `acme` on the **Hibernate session** and enables the internal tenant filter with that value. The transaction manager begins the JPA transaction and binds the `EntityManager` to the thread. This binding is separate from `TenantScope`.
5. The proxy invokes **InvoiceService**. The injected `EntityManager` delegates to the transaction-bound instance. Hibernate translates the JPQL into SQL that restricts both `invoice_number` and `tenant_id`.
6. Hibernate executes a prepared statement with both parameter values. **PostgreSQL** excludes Globex by the SQL predicate and returns the matching Acme UUIDs.
7. The proxy asks the transaction manager to complete the transaction. Spring unbinds and closes the `EntityManager` it opened. On success the proxy returns the list; whether the call returns or throws, `finally` clears the tenant.

The query has this SQL shape; Hibernate chooses the aliases and parameter ordering:

```sql
select id
from invoice
where invoice_number = ?
  and tenant_id = ?
```

A write follows the same opening path. At `persist()`, Hibernate makes the `Invoice` managed and supplies the `@TenantId` value from the session. The insert can wait until *flush*, when Hibernate sends pending changes to the database, normally before commit for this service. PostgreSQL checks the tenant-and-number uniqueness constraint when it executes the insert. The problem can therefore surface after `issue()` has produced a UUID but before `issueFor()` returns it to its caller.

The session also owns the *first-level cache*, its in-memory record of managed entities. The lookup is scoped to that session, not to the value a later call happens to place in `ThreadLocal`. If an entity is already managed, a lookup may return it without issuing SQL. This is why changing the surrounding tenant string cannot be used to retarget an existing session. For cross-tenant work, close the transaction and session for one tenant before opening the next.

### See It Yourself

Temporarily merge these log settings into a local `application.yml`. SQL logging shows the statement; JDBC bind logging shows the parameter values. Do not enable bind logging broadly in production: other queries may contain personal data or secrets.

```yaml
logging:
  level:
    org.hibernate.SQL: debug
    org.hibernate.orm.jdbc.bind: trace
```

Call `issueFor("acme", "2026-0042")` and `issueFor("globex", "2026-0042")` against a clean test database. Then call `findFor` once for each tenant. Verify the insert binds the expected `tenant_id`, the lookup binds the same invoice number with different tenant values, and each result contains only its own UUID. Set a breakpoint in `resolveCurrentTenantIdentifier()` and another in `findIds()` to see the resolver run during session creation, before the service executes the query. Call `findIds()` through the Spring bean with no scope to verify that opening the persistence context fails.

**Key points**
- Startup builds shared mapping metadata; session creation binds one tenant value for the unit of work.
- Hibernate adds the tenant condition to mapped SQL before PostgreSQL executes it.
- A transaction-bound session and its managed entities must never be reused for another tenant.

## Close the Production Gaps

The most important question for a new data-access path is whether it goes through Hibernate’s mapped operations. A *native query* supplies SQL directly. Hibernate does not rewrite that SQL to insert the tenant restriction, even when it runs through a tenant-bound `EntityManager`. The same applies to SQL executed directly through JDBC.

```mermaid
flowchart TD
    A["Invoice export"] --> B["Mapped query"]
    A --> C["Native SQL"]
    B --> D["Hibernate tenant restriction"]
    C --> E["Explicit tenant parameter"]
    D --> F["PostgreSQL"]
    E --> F
```
1. **Invoice export** starts with a verified tenant and chooses how to read the data.
2. A **Mapped query** runs against entity mappings, so **Hibernate tenant restriction** supplies the tenant condition for the invoice query before sending it to **PostgreSQL**.
3. **Native SQL** goes out as written. An **Explicit tenant parameter** must be bound from the verified scope, not a request field.
4. **PostgreSQL** executes the resulting SQL. Without a tenant predicate or independent database policy, it has no reason to hide Globex’s rows from an Acme export.

### Handwritten SQL

Here is the original export mistake. Parameterizing `number` prevents it from changing the structure of the SQL; it does not restrict which organization the query reads.

```java
package com.example.tenancy;

import java.util.List;

import org.springframework.jdbc.core.JdbcTemplate;

public class UnsafeInvoiceExport {

    private final JdbcTemplate jdbc;

    public UnsafeInvoiceExport(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public List<String> findNumbers(String number) {
        return jdbc.queryForList("""
                select invoice_number from invoice
                where invoice_number = ?
                """, String.class, number); // Matches both tenants.
    }
}
```

Prefer the mapped query when it can express what you need. When SQL is necessary, include tenant ownership in the query. In a join between tenant-owned tables, match the tenant on both sides as part of the join, even if you already restrict the starting table.

```java
package com.example.tenancy;

import java.util.List;

import org.springframework.jdbc.core.JdbcTemplate;

public class TenantScopedInvoiceExport {

    private final JdbcTemplate jdbc;

    public TenantScopedInvoiceExport(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public List<String> findNumbers(String number) {
        return jdbc.queryForList("""
                select invoice_number from invoice
                where tenant_id = ? and invoice_number = ?
                """, String.class, TenantScope.requireTenant(), number);
    }
}
```

Protect writes as carefully as reads. For example, a line item with tenant `acme` must not reference a Globex invoice, even if the invoice UUID is otherwise valid. A tenant-aware foreign key makes the database reject that relationship, regardless of which code path wrote it. The extra unique constraint supplies the referenced key for PostgreSQL; the additional index has a write and storage cost.

```sql
alter table invoice
    add constraint invoice_tenant_id_uk unique (tenant_id, id);

create table invoice_line (
    id uuid primary key,
    tenant_id text not null,
    invoice_id uuid not null,
    constraint invoice_line_owner_fk
        foreign key (tenant_id, invoice_id)
        references invoice (tenant_id, id)
);
```

### Work That Moves Threads

An executor runs tasks on worker threads. `ThreadLocal` does not carry the caller’s value into such a task. Passing a verified tenant explicitly and opening the scope on the worker makes the boundary visible. Do not copy arbitrary headers into the task, or start the transaction on the submitting thread and expect the worker to join it.

```java
package com.example.tenancy;

import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;

public class AsyncInvoiceLookup {

    private final Executor executor;
    private final InvoiceJob job;

    public AsyncInvoiceLookup(Executor executor, InvoiceJob job) {
        this.executor = executor;
        this.job = job;
    }

    public CompletableFuture<List<UUID>> submit(String verifiedTenant, String number) {
        return CompletableFuture.supplyAsync(
                () -> job.findFor(verifiedTenant, number), executor);
    }
}
```

For a scheduled export, select tenants from an authorized inventory and open a separate unit of work for each. For a durable queue, authenticate the producer and authorize the consumer’s action for the tenant before binding the message’s tenant identifier. The message itself is not proof of authority. Bound concurrency at the worker or dispatcher; otherwise a large tenant can fill the queue or occupy every database connection while small tenants wait.

### Load and Failure

The unique index on `(tenant_id, invoice_number)` supports the example lookup. It does not automatically support an export ordered by issue date or a query for open invoices. Design indexes for the tenant predicate and the actual query shape. Inspect PostgreSQL plans with representative data for both small and large tenants. A query that finishes quickly for Acme’s ten invoices may still spend most of its time reading Globex’s history.

Set limits on concurrent exports and imports, and avoid transactions that hold a connection while waiting for a remote upload. Track pool wait time, query latency, and queue age. Put tenant IDs in access-controlled diagnostic logs when useful, but avoid using every tenant as a label on every metric: the number of distinct time series grows with the tenant count. If a tenant still dominates capacity after the workload is bounded, separate infrastructure may be a better answer than another application-level filter.

**Key points**
- Review raw SQL and direct JDBC separately from Hibernate’s mapped queries.
- Protect relationships with tenant-aware foreign keys where both tables carry tenant ownership.
- Pass verified tenant identity explicitly into asynchronous work and bound expensive jobs.

## What Multi-Tenancy Is NOT

```mermaid
flowchart LR
    A["Invoice operation"] --> B["Permission check"]
    B -->|Authorized mapped access| C["ORM tenant scope"]
    B -->|Authorized handwritten SQL| F["Explicit tenant scoping"]
    C --> D["Database access rules"]
    F --> D
    A -.->|Consumes capacity| E["Shared resource budget"]
```
1. **Invoice operation** is the work someone wants to do, such as issuing or exporting an invoice.
2. **Permission check** decides whether that caller can perform that action for the selected tenant.
3. **ORM tenant scope** limits mapped data access for operations that pass through Hibernate’s tenant-aware mappings.
4. **Database access rules** determine what the database accepts from the connected role. They apply independently of whether Hibernate generated the statement.
5. **Shared resource budget** is the capacity the operation consumes: connections, CPU, memory, and disk throughput. Passing the earlier checks does not reserve capacity for other tenants.

### Not Authorization

A user might belong to Acme but be allowed only to view invoices. The same user might have write access in Globex. `@TenantId` does not know either fact. Verify the requested action and tenant against the caller’s permissions. A tenant-specific endpoint, signed tenant claim, or message attribute is useful input to that decision, not a substitute for it.

### Not a Database Policy

With shared tables and a role that can read every invoice, the database trusts the application to add the correct predicate. PostgreSQL *row-level security* is a separate mechanism: the database evaluates policies to decide which rows a role may read or modify. It can cover both mapped and handwritten SQL, but only if the runtime role is subject to the policies and the tenant identity they rely on is established correctly. Table owners normally bypass row-level security unless it is forced; superusers and roles with `BYPASSRLS` bypass it. Test policies using the application’s actual role, not the migration owner. If a policy relies on connection state, set it for the transaction and verify it cannot carry over when the pooled connection is reused.

### Not Resource Isolation

Acme’s read cannot see Globex’s invoice through the mapped query, but it can still wait for a connection occupied by Globex’s import. A schema per tenant does not fix that, and separate databases on one server can still compete for disk throughput. Decide whether fair scheduling is enough or whether the product promises independently provisioned capacity. Those are different contracts.

**Key points**
- Membership and permission checks precede tenant scoping.
- Hibernate’s tenant restriction is not a PostgreSQL security policy.
- Data separation and resource separation solve different failures.

## Putting It All Together

Test isolation with overlapping business data. Seeing one row after inserting one row proves little: the query would pass without a tenant predicate. Give Acme and Globex the same invoice number, capture both UUIDs, and assert exactly what each tenant can see. Run the test against PostgreSQL with the migration applied. Leave the test method itself nontransactional so each entry-point call opens its own tenant-bound transaction.

```mermaid
flowchart LR
    A["Acme scope"] --> B["Acme 2026-0042"]
    C["Globex scope"] --> D["Globex 2026-0042"]
    B --> E["Read as Acme"]
    D --> E
    E --> F["Only Acme ID"]
```
1. **Acme scope** issues **Acme 2026-0042** in a transaction bound to Acme.
2. **Globex scope** issues **Globex 2026-0042** in a separate transaction bound to Globex.
3. Both rows exist when **Read as Acme** looks up `2026-0042`. Matching by invoice number alone would return both.
4. **Only Acme ID** is the expected result. The test also reads as Globex to verify the boundary in the opposite direction.

The example test assumes a Boot application class above `com.example.tenancy` and an isolated test database. Its constructor receives the same beans used in production. The final assertion verifies that a later service call on the same thread cannot inherit the last tenant.

```java
package com.example.tenancy;

import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

@SpringBootTest(useMainMethod = SpringBootTest.UseMainMethod.ALWAYS)
class InvoiceIsolationTest {

    private final InvoiceJob job;
    private final InvoiceService service;

    @Autowired
    InvoiceIsolationTest(InvoiceJob job, InvoiceService service) {
        this.job = job;
        this.service = service;
    }

    @Test
    void isolatesEqualInvoiceNumbersAndClearsTenant() {
        String number = "2026-0042";
        UUID acmeId = job.issueFor("acme", number);
        UUID globexId = job.issueFor("globex", number);

        assertNotEquals(acmeId, globexId);
        assertEquals(List.of(acmeId), job.findFor("acme", number));
        assertEquals(List.of(globexId), job.findFor("globex", number));
        assertThrows(RuntimeException.class, () -> service.findIds(number));
    }
}
```

Before shipping, apply the same two-tenant test data to every export, background job, and handwritten SQL path. For exports, assert identifiers or payloads that differ between tenants, not just a shared invoice number. Test an unauthorized tenant selection at the entry boundary, and test cleanup after a failed operation on a reused worker thread. If your application supports direct lookup by identifier, give an Acme caller a known Globex UUID and verify that path does not expose the row.

For a schema- or database-per-tenant design, change what you verify, not the underlying test idea. Force connection reuse across tenants in the schema design. Verify the selected database and the handling of an unknown tenant in the database design. In either case, test provisioning and migration failure: a tenant whose storage is not ready should fail explicitly, never fall back to another tenant’s storage.

**Key points**
- Test with two real tenant scopes and overlapping business keys.
- Verify mapped access, handwritten SQL, background work, and failure cleanup independently.
- Keep one verified tenant bound from before transaction creation until after transaction completion.
