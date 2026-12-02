# OWASP Top 10 for Java Developers

Alex signs in to a billing portal and opens a $12.50 invoice. The Java application checks that Alex is signed in, reads the invoice from PostgreSQL, and returns it as JSON. The feature passes its first test: Alex can see the invoice.

Then a reviewer asks what happens if Blair, another signed-in customer, requests the same invoice. The database query checks the invoice ID but not the owner. The application knows who Blair is; it never checks whether Blair may see this record. That is the difference between authentication, which establishes identity, and authorization, which decides what that identity may do.

The team changes the query to require both the invoice ID and the authenticated customer's identity. Alex still gets the invoice. Blair gets the same `404 Not Found` as a customer asking for an invoice that does not exist. The team adds a test for each case.

A later incident reveals a second problem: when the application cannot get a database connection, the old code also returns `404`. Now customers think invoices have disappeared. The team separates “no visible invoice” from “we could not check” and gives operations a signal for the second case.

**The OWASP Top 10 is an awareness guide from the Open Worldwide Application Security Project that groups major web application security risks so teams can ask better design, implementation, and operations questions.**

## Turn the Top 10 Into Review Questions

Start with the promise your service makes: a customer can read their own invoices and nobody else's. A *trust boundary* is a point where information crosses between parties with different permissions or responsibilities. The invoice ID crosses from the caller into the application. The application can use that ID to identify a record, but it cannot use the ID to establish who is asking.

The OWASP Top 10:2025 gives you ten ways to challenge a change like this. Use the categories to find questions your review missed, not to assign each bug to exactly one bucket. A missing ownership check can be both an access control failure in the implementation and a design failure if nobody specified how ownership works.

```mermaid
flowchart LR
    Change["Proposed change"] --> Boundary["Trust boundary"]
    Boundary --> Failure["Failure path"]
    Failure --> Control["Control"]
    Control --> Evidence["Evidence"]
```
1. **Proposed change** is the invoice read endpoint. Write down what it promises before reviewing the implementation.
2. **Trust boundary** is where the caller supplies an invoice ID. The caller chooses the ID; the application establishes the caller's identity separately.
3. **Failure path** describes how the promise breaks: a query that ignores ownership can return someone else's invoice.
4. **Control** is the safeguard that prevents or detects the failure. Here, the query requires the ID and the authenticated owner's name.
5. **Evidence** shows that the control works. Read the same fixture invoice as its owner and as a different customer, and check that the results differ as intended.

| OWASP Top 10:2025 category | Question to ask in a Java review |
|---|---|
| A01 — Broken Access Control | Do we check permission on the specific record, or does the route only require sign-in? |
| A02 — Security Misconfiguration | Does the deployed configuration expose diagnostic routes, detailed errors, or permissions the application does not need? Inspect what is deployed, not just what is in Git. |
| A03 — Software Supply Chain Failures | Can we account for the libraries, build tools, and container images that produce and run the application, including libraries pulled in by other libraries? |
| A04 — Cryptographic Failures | Is sensitive data protected in storage and in transit? For example, do clients verify the server's certificate when using Transport Layer Security (TLS)? |
| A05 — Injection | Can input become part of an instruction instead of remaining data? In SQL, send untrusted values separately from the statement text. |
| A06 — Insecure Design | Did we define who may read an invoice before choosing a framework annotation? A correct implementation cannot rescue an authorization rule that was never specified. |
| A07 — Authentication Failures | Can the application establish or retain the wrong identity? Review sign-in, account recovery, and when a previously signed-in session stops being valid. |
| A08 — Software or Data Integrity Failures | Before trusting a particular build output or import file, do we verify that it came from an approved producer and was not altered? |
| A09 — Security Logging and Alerting Failures | Can someone detect a security-relevant event, tell it apart from an ordinary error, and know who should respond? |
| A10 — Mishandling of Exceptional Conditions | When a dependency times out or returns an unexpected result, do we preserve the security rule and report what failed, or continue as if the operation succeeded? |

A03 and A08 can meet in the same deployment. A compromised build process is a supply chain problem. A deployment that accepts a substituted build output without checking its origin has an integrity problem. The distinction helps you choose where to put a control: in the production process, at the acceptance point, or both.

**Key points**
- Start with a specific promise about who may do what.
- Use the categories to find missing review questions, not to label every bug.
- Name the evidence you need before calling a risk addressed.

## Put Authorization in the Data Lookup

Use a Spring Boot application with the `spring-boot-starter-webmvc`, `spring-boot-starter-security`, and `spring-boot-starter-jdbc` starters and the PostgreSQL JDBC driver, `org.postgresql:postgresql`. JDBC is Java's API for talking to a database. Spring's `JdbcTemplate` acquires a connection, runs a statement, and turns the result into Java objects. Put each public type in its own file under `com.example.invoices`.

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

An invoice has a UUID, an owner, and a total in cents. A UUID identifies a record; it is not a credential. This example assumes one account system whose usernames are unique, stable, and never reassigned. If your product supports username changes or multiple identity providers, map the signed-in identity to an immutable internal account ID and store that ID on the invoice instead.

```sql
CREATE TABLE invoices (
    id uuid PRIMARY KEY,
    owner_username text NOT NULL,
    total_cents bigint NOT NULL CHECK (total_cents >= 0)
);
```

Return a record that contains only what the caller needs. In particular, the response does not need the stored owner name.

```java
package com.example.invoices;

import java.util.UUID;

public record InvoiceSummary(UUID id, long totalCents) {
}
```

### Wrong: Look Up the ID Alone

This example is not registered as a Spring component. Notice that it already uses a SQL placeholder, `?`, for the invoice ID. That is good for keeping the value separate from the SQL instruction, but it does nothing to decide whether the caller may read the row.

```java
package com.example.invoices;

import java.util.Optional;
import java.util.UUID;

import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;

public class UnscopedInvoiceLookup {
    private final JdbcTemplate jdbc;

    public UnscopedInvoiceLookup(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<InvoiceSummary> findById(UUID invoiceId) {
        try {
            return jdbc.query(
                    "SELECT id, total_cents FROM invoices WHERE id = ?", // No owner check.
                    (row, rowNumber) -> new InvoiceSummary(
                            row.getObject("id", UUID.class), row.getLong("total_cents")),
                    invoiceId).stream().findFirst();
        } catch (DataAccessException failure) {
            return Optional.empty(); // A failed lookup is not an empty result.
        }
    }
}
```

### Right: Require the ID and the Authenticated Owner

A *principal* is the identity the application associates with a request. In this endpoint Spring MVC supplies it from the authenticated request. The caller supplies the invoice ID, but there is no owner field in the request. The controller gets the owner name from `principal.getName()`.

```mermaid
flowchart LR
    Request["Invoice GET request"] --> Gate["Security filter chain"]
    Gate -->|"Authenticated and allowed"| Owner["Principal name"]
    Gate -->|"Basic authentication failed or caller is anonymous"| Unauthorized["401 Unauthorized"]
    Owner --> Query["ID and owner lookup"]
    Query -->|"Match"| Found["200 invoice"]
    Query -->|"No match"| Hidden["404 not found"]
```
1. An **Invoice GET request** with a valid UUID and an `Accept` header compatible with JSON (or no `Accept` header) reaches the **Security filter chain**. The chain processes Basic credentials before enforcing the route’s authentication requirement.
2. On the **Authenticated and allowed** branch, **Principal name** comes from the authenticated request. Failed Basic authentication or denial of an anonymous caller yields **401 Unauthorized** before any lookup. The default Basic entry point normally includes `WWW-Authenticate`, but omits it for `X-Requested-With: XMLHttpRequest`.
3. **Principal name** is passed with the requested ID to **ID and owner lookup**. The database must find one row that satisfies both conditions.
4. A **Match** produces **200 invoice**. **No match** produces **404 not found**, whether the ID is absent or belongs to someone else. Neither branch describes a failed query.

A *prepared statement* is the JDBC object that keeps the statement text and its parameter values separate. Binding means supplying a value for a numbered placeholder. This query binds both values and lets a database exception propagate instead of turning it into an empty result.

```java
package com.example.invoices;

import java.util.Optional;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

@Repository
public class InvoiceStore {
    private static final String SELECT_FOR_OWNER = """
            SELECT id, total_cents
            FROM invoices
            WHERE id = ?
              AND owner_username = ?
            """;

    private final JdbcTemplate jdbc;

    public InvoiceStore(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<InvoiceSummary> findForOwner(UUID invoiceId, String ownerUsername) {
        return jdbc.query(SELECT_FOR_OWNER, statement -> {
            statement.setObject(1, invoiceId);
            statement.setString(2, ownerUsername); // Bind the authenticated identity.
        }, (row, rowNumber) -> new InvoiceSummary(
                row.getObject("id", UUID.class),
                row.getLong("total_cents"))).stream().findFirst();
    }
}
```

A `SecurityFilterChain` is an ordered set of servlet filters that handle security before the controller runs. Use HTTP Basic for this example so that an unauthenticated invoice request gets `401 Unauthorized` rather than a redirect to a sign-in page. Basic carries credentials; it does not encrypt them. Use TLS outside local testing and connect the chain to your application's account system rather than relying on Boot's development credentials. Alex and Blair are fixture identities in the tests at the end.

Permit internal servlet `ERROR` dispatches so Boot can render errors at `/error`. A direct client request to `/error` still falls through to `denyAll()`.

```java
package com.example.invoices;

import jakarta.servlet.DispatcherType;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class InvoiceSecurity {
    @Bean
    SecurityFilterChain invoiceChain(HttpSecurity http) throws Exception {
        return http
                .authorizeHttpRequests(rules -> rules
                        .dispatcherTypeMatchers(DispatcherType.ERROR).permitAll()
                        .requestMatchers(HttpMethod.GET, "/invoices/{invoiceId}")
                        .authenticated() // This checks identity, not invoice ownership.
                        .anyRequest().denyAll())
                .httpBasic(Customizer.withDefaults())
                .build();
    }
}
```

The controller maps a visible invoice to `200` and an ordinary miss to `404`. The `no-store` cache directive tells compliant clients and intermediaries not to store either response. The two misses have the same status and response shape; that is not a guarantee that they take exactly the same time.

```java
package com.example.invoices;

import java.security.Principal;
import java.util.UUID;

import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InvoiceController {
    private final InvoiceStore invoices;

    public InvoiceController(InvoiceStore invoices) {
        this.invoices = invoices;
    }

    @GetMapping("/invoices/{invoiceId}")
    public ResponseEntity<InvoiceSummary> read(
            @PathVariable("invoiceId") UUID invoiceId, Principal principal) {
        return invoices.findForOwner(invoiceId, principal.getName())
                .map(invoice -> ResponseEntity.ok()
                        .cacheControl(CacheControl.noStore())
                        .body(invoice))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND)
                        .cacheControl(CacheControl.noStore())
                        .build());
    }
}
```

**Key points**
- A route can require authentication without checking permission on a record.
- A bound parameter protects the SQL instruction; an owner predicate protects the record.
- Derive the owner from trusted identity and keep lookup failures distinct from misses.

## Under the Hood

Two sets of routing information are built during initialization. Calling `HttpSecurity.build()` creates a `DefaultSecurityFilterChain` with a request matcher, which decides whether the chain applies, and an ordered list of filters. In this example the chain can handle any request; the rules inside it decide which route to allow. Separately, Spring MVC's `RequestMappingHandlerMapping` registers the `@GetMapping` method and its route. Spring does not scan the controller for annotations on each request.

The diagram follows one synchronous invoice GET. **Store** includes both `InvoiceStore` and `JdbcTemplate`. The branch that reaches the store assumes a valid UUID, a request that accepts JSON, and a working database.

```mermaid
sequenceDiagram
    participant C as Caller
    participant S as Security
    participant M as MVC
    participant J as Store
    participant P as PostgreSQL
    C->>S: GET invoice
    S->>S: Make context available and process Basic credentials
    alt Basic authentication failed
        S-->>C: 401 from the Basic entry point
    else Basic filter continues
        S->>S: Authorize invoice GET
        alt Route denied for an anonymous caller
            S-->>C: 401 via ExceptionTranslationFilter
        else Route allowed
            S->>M: Continue the filter chain
            M->>J: Read by ID and owner
            J->>P: Execute parameterized SELECT
            P-->>J: One row or no rows
            J-->>M: Optional invoice
            M-->>C: 200 JSON or 404
        end
    end
```
1. **Caller** sends **GET invoice**. The servlet container calls `DelegatingFilterProxy`, which forwards to Spring Security's `FilterChainProxy`. That proxy selects the first matching `SecurityFilterChain`; it does not merge filters from several chains.
2. `SecurityContextHolderFilter` makes the security context available for this request. When `BasicAuthenticationFilter` extracts credentials for a caller that still needs authentication, it asks an `AuthenticationManager` to verify them. On success the context holds the resulting `Authentication`. When Basic authentication fails, the filter can invoke its entry point and return `401` without reaching route authorization.
3. If the Basic filter continues, `AuthorizationFilter` evaluates the route. For this invoice GET, denial of an anonymous caller reaches `ExceptionTranslationFilter`, which invokes the entry point for `401`. An authenticated caller denied by a different route rule can instead get `403` through the access-denied handler. Neither denial requires an invoice query.
4. On **Route allowed**, **Security** lets the filter chain continue to **MVC**. `DispatcherServlet` finds the registered handler. `RequestMappingHandlerAdapter` arranges argument resolution and invocation: MVC converts the path segment to a `UUID` and obtains the principal from the servlet request. An invalid UUID fails conversion before the store is called.
5. **MVC** calls **Store** to **Read by ID and owner**. The controller combines the caller's invoice ID with the trusted principal name. The application has finished checking the route, but has not yet established that the row is visible.
6. **Store** uses `JdbcTemplate` to **Execute parameterized SELECT**. It obtains a JDBC connection through `DataSourceUtils`, prepares the SQL, calls the setter that binds both values, and executes the statement. The servlet request thread waits for the connection and the query; JDBC does not dispatch this work to a separate application worker.
7. **PostgreSQL** returns **One row or no rows**. Both predicates must hold, and the primary key permits at most one matching row. PostgreSQL chooses the execution plan. The order in which the predicates are written is not a promise about how it checks them.
8. **Store** returns an **Optional invoice** to **MVC**. `JdbcTemplate` calls the row mapper for each returned row, closes the result set and statement, and releases the connection. With a pool and no surrounding transaction, closing the borrowed handle normally returns the underlying connection to the pool for reuse. The pool may instead retire it, for example if it has reached its configured lifetime.
9. **MVC** returns **200 JSON or 404** to **Caller**. For `200`, an `HttpMessageConverter` writes the `InvoiceSummary` as JSON using Jackson. For `404`, the controller returns no body. When the security filters unwind, they clear the request's security context so the next request on the same thread does not inherit it.

Notice where each decision lives. Spring Security knows whether there is a signed-in caller and whether that caller may reach the route. PostgreSQL knows whether the requested ID and owner match the same row. Neither layer makes the other's decision. And although the security context is available on the request thread by default, you should not assume it appears on a worker thread you start yourself. Pass the account ID explicitly into a job that needs it, and decide where that job rechecks permission.

### See It Yourself

For a local run, add these logger levels to `application.yml`. The filter trace lets you follow which filters run. The JDBC debug log lets you see the prepared SQL text with its placeholders. Leave bind-value logging off; diagnostic logs should not become a second copy of customer data.

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

Set breakpoints in `InvoiceController.read` and `InvoiceStore.findForOwner`. Compare a request with no identity and an authorized request for a fixture invoice. Only the latter should reach those breakpoints. Then compare two signed-in fixture identities: both can reach the controller, but the authorized lookup returns a row only for the owner.

**Key points**
- Startup builds filter and route registrations; request handling uses them.
- Route authorization runs before MVC; the ownership predicate runs in PostgreSQL.
- Synchronous JDBC occupies the request thread while it waits.

## Keep Failure Safe Under Load

A connection pool keeps database connections ready for reuse and sets a limit on how many an application instance can use at once. When all connections are busy, requests wait for one. Under load, catching that failure and returning `404` does not reduce the pressure. It just makes the outage look like missing data and deprives operations of a useful signal.

```mermaid
flowchart LR
    Lookup["Authorized lookup"] --> Outcome{"Database outcome"}
    Outcome -->|"Row found"| Found["200 invoice"]
    Outcome -->|"Query found no row"| Missing["404 not found"]
    Outcome -->|"Connection unavailable"| Busy["503 unavailable"]
    Outcome -->|"Other database failure"| Error["Other 5xx"]
```
1. **Authorized lookup** has already passed the route check and asks the database for a row scoped to the caller. **Database outcome** determines whether the read succeeded, found nothing, or failed.
2. **Row found** yields **200 invoice** because both conditions matched.
3. **Query found no row** yields **404 not found** because the query completed and no invoice was visible to the caller.
4. **Connection unavailable** yields **503 unavailable** when Spring reports that it could not obtain a JDBC connection. The caller gets a short explanation, not connection details.
5. **Other database failure** stays on the **Other 5xx** error path in this example. A broken statement is not an invoice miss just because both result in no invoice body.

A controller advice is a Spring MVC component that can handle exceptions from selected controllers. Map the known connection acquisition failure without exposing a database URL, driver error, or stack trace. Other errors remain errors; do not assume every database timeout becomes the same Spring exception.

```java
package com.example.invoices;

import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.CannotGetJdbcConnectionException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice(assignableTypes = InvoiceController.class)
public class InvoiceReadErrors {
    @ExceptionHandler(CannotGetJdbcConnectionException.class)
    public ResponseEntity<ProblemDetail> connectionUnavailable() {
        var problem = ProblemDetail.forStatusAndDetail(
                HttpStatus.SERVICE_UNAVAILABLE,
                "Invoice lookup is temporarily unavailable."); // Public message, not driver text.
        return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
                .cacheControl(CacheControl.noStore())
                .body(problem);
    }
}
```

Bound connection acquisition and statement execution separately. These `application.yml` values are examples, not tuning targets. With the starter's Hikari connection pool, a maximum of eight connections per instance means three instances can hold up to 24 application connections. Account for other services before raising the limit. The connection timeout is in milliseconds and limits the wait to borrow a connection, not the time PostgreSQL spends running SQL.

```yaml
spring:
  datasource:
    url: ${INVOICES_DB_URL}
    username: ${INVOICES_DB_USERNAME}
    password: ${INVOICES_DB_PASSWORD}
    hikari:
      maximum-pool-size: 8
      connection-timeout: 1000
```

PostgreSQL can bound statement execution for the application role. Apply this as a database administrator to an existing role and database; the new setting takes effect for new sessions. Use a non-owner application role and check its inherited privileges. A `GRANT SELECT` does not undo grants the role already has.

```sql
GRANT SELECT ON TABLE invoices TO invoices_app;

ALTER ROLE invoices_app IN DATABASE invoices
    SET statement_timeout = '1500ms';
```

Neither timeout is an end-to-end request deadline. A request also spends time authenticating, moving data across the network, and writing the response. Test the combined behavior with your actual driver and deployment settings. Do not add automatic retries just because this read can be repeated without changing data. Retrying during pool saturation adds more attempts to the same queue.

Give operators two distinct outcomes to look for: `no_visible_invoice` and `invoice_lookup_unavailable`. An ordinary `404` cannot tell you whether the ID was absent or belonged to someone else. Do not add a second, unscoped query just to label that metric. Count failures by route and outcome, put a request identifier in diagnostic logs for correlation, and leave credentials and invoice contents out. Give an alert an owner and a first check, such as comparing connection acquisition failures with database saturation.

**Key points**
- Return `404` for a completed lookup with no visible row, not for a failed lookup.
- Pool acquisition and database execution need separate limits.
- Report what you know without exposing private data or making a second privileged query.

## What the OWASP Top 10 Is NOT

```mermaid
flowchart LR
    Catalog["Risk category"] --> Rule["Application rule"]
    Rule --> Behavior["Behavior evidence"]
    Rule --> Review["Design evidence"]
    Rule --> Operations["Operational evidence"]
```
1. A **Risk category** tells you where to ask a question. Turn it into an **Application rule**, such as “only the invoice owner may read the invoice.”
2. **Application rule** leads to **Behavior evidence**: tests establish what happens for the owner, another customer, and an unauthenticated caller.
3. **Application rule** also leads to **Design evidence**: a reviewer can trace the trusted identity from sign-in to the query predicate.
4. **Application rule** leads to **Operational evidence**: the team can recognize when the database cannot answer without misreporting it as an ordinary miss.

### Not an Exhaustive Checklist

Checking all ten categories does not tell you whether a support employee can read a customer invoice, whether a shared account is allowed, or how access ends when a customer leaves. Those are product rules. Write them down with the people who own the billing process before deciding where to enforce them.

### Not a Scanner or a Framework Guarantee

A dependency scanner compares the libraries you use with records of known vulnerabilities. It cannot tell whether Blair should see Alex's invoice. Spring Security enforces the rules you configure; `.authenticated()` does not infer ownership from the route name. Use scanner results as evidence about dependencies and use design review and behavior tests as evidence about permissions.

### Not a Priority Order for Your Service

A public billing portal and an internal job that imports supplier invoices have different trust boundaries. For the portal, reading another customer's invoice may be the first issue to fix. For the job, accepting an invoice file without verifying who produced it may be more urgent. Prioritize the data at risk, who can reach the feature, and what happens if the control fails.

**Key points**
- The catalog prompts questions; your application defines the rules.
- Scanners, tests, and production signals answer different questions.
- Prioritize by the consequences in your system, not the category number.

## Putting It All Together

Test the rule at the boundary where it is meant to hold. An MVC slice test starts the web layer without starting the whole application. Here it keeps the real security chain and controller but replaces `InvoiceStore` with a mock, a stand-in whose responses the test controls. Use `spring-boot-starter-webmvc-test` and `spring-boot-starter-security-test` in test scope. The latter supplies Spring Security’s test library and Boot’s MockMvc security integration.

```mermaid
flowchart LR
    Suite["Invoice checks"] --> Anonymous["No identity gets 401"]
    Suite --> Owner["Owner gets 200"]
    Suite --> Other["Other customer gets 404"]
    Suite --> Missing["Missing invoice gets 404"]
    Suite --> Failure["Connection failure gets 503"]
```
1. **Invoice checks** exercise the same route with controlled identities and store results.
2. **No identity gets 401** checks that the security chain stops the call before it touches the store.
3. **Owner gets 200** checks that MVC supplies the owner's identity and returns the invoice.
4. **Other customer gets 404** checks that the controller passes the other customer's name and does not disclose the invoice.
5. **Missing invoice gets 404** checks that an absent record receives the same status as an invisible one.
6. **Connection failure gets 503** checks that a known acquisition failure cannot masquerade as an ordinary miss.

```java
package com.example.invoices;

import java.sql.SQLException;
import java.util.Optional;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.CannotGetJdbcConnectionException;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

@WebMvcTest(InvoiceController.class)
@Import(InvoiceSecurity.class)
class InvoiceControllerTest {
    private static final UUID INVOICE_ID =
            UUID.fromString("cbb879c2-084a-4dee-887e-ff5f5da2581e");
    private static final UUID MISSING_ID =
            UUID.fromString("14cfa902-529f-473c-944c-924678c98b99");

    @Autowired
    private MockMvcTester mvc;

    @MockitoBean
    private InvoiceStore invoices;

    @Test
    void anonymousRequestDoesNotReachStore() {
        assertThat(mvc.get().uri("/invoices/{invoiceId}", INVOICE_ID))
                .hasStatus(HttpStatus.UNAUTHORIZED);
        verifyNoInteractions(invoices);
    }

    @Test
    @WithMockUser(username = "alex")
    void ownerCanReadInvoice() {
        when(invoices.findForOwner(INVOICE_ID, "alex"))
                .thenReturn(Optional.of(new InvoiceSummary(INVOICE_ID, 1250)));

        assertThat(mvc.get().uri("/invoices/{invoiceId}", INVOICE_ID))
                .hasStatusOk()
                .bodyJson().extractingPath("$.id").isEqualTo(INVOICE_ID.toString());
    }

    @Test
    @WithMockUser(username = "blair")
    void anotherCustomersInvoiceLooksMissing() {
        when(invoices.findForOwner(INVOICE_ID, "blair")).thenReturn(Optional.empty());
        when(invoices.findForOwner(MISSING_ID, "blair")).thenReturn(Optional.empty());

        assertThat(mvc.get().uri("/invoices/{invoiceId}", INVOICE_ID))
                .hasStatus(HttpStatus.NOT_FOUND);
        assertThat(mvc.get().uri("/invoices/{invoiceId}", MISSING_ID))
                .hasStatus(HttpStatus.NOT_FOUND);
        verify(invoices).findForOwner(INVOICE_ID, "blair"); // Use the signed-in name.
    }

    @Test
    @WithMockUser(username = "alex")
    void unavailableConnectionIsNotReportedAsMissing() {
        when(invoices.findForOwner(INVOICE_ID, "alex"))
                .thenThrow(new CannotGetJdbcConnectionException(
                        "Fixture connection failure", new SQLException("Fixture cause")));

        assertThat(mvc.get().uri("/invoices/{invoiceId}", INVOICE_ID))
                .hasStatus(HttpStatus.SERVICE_UNAVAILABLE);
    }
}
```

`@WithMockUser` supplies a test identity. It does not prove that the production account system verifies passwords correctly. Likewise, a mocked store can prove that MVC passes Blair's name, but it cannot prove that the real SQL uses it. Add a database integration test that inserts an Alex-owned row in PostgreSQL, calls the real `InvoiceStore` for Alex and Blair using the same ID, and asserts that only Alex gets a result. That test catches a regression in which someone removes the owner predicate but leaves the method signature intact.

The next time you review an invoice change, ask for evidence at three points: the route knows who is calling, the data lookup enforces what that caller may see, and the runtime reports when it could not make that decision. That turns a broad OWASP category into an application rule you can test and operate.

**Key points**
- Test the denied path as deliberately as the successful one.
- Use MVC tests for policy wiring and real PostgreSQL tests for the ownership query.
- Keep identity checks, record authorization, and dependency failures observable as separate decisions.
