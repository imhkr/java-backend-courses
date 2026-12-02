# The Self-Invocation Trap

An invoice import writes two rows: a header and a line. The line for invoice 101 has a quantity of zero, so PostgreSQL rejects it. The import reports a failure. When you check the database, the header is still there.

You meant the two writes to run in one transaction: either both become permanent, or neither does. You put `@Transactional` on `writeInvoice`, the method that makes both inserts. But `importInvoice` calls it with `this.writeInvoice(...)`, and the header survives.

Then you call `writeInvoice` directly from another Spring-managed object. You get the same database error, but this time the header disappears. The SQL and the annotation have not changed. The route into the method has.

Spring can give callers a proxy, an object that receives method calls before forwarding them to the real service. On the working path, that proxy runs the transaction logic. Once the call reaches the service itself, `this` refers to the service, not the proxy. Moving the write to a second service gives the importer a proxy to call.

**The self-invocation trap occurs when a method calls another method on its own target object, bypassing behavior that Spring applies only to calls entering through a proxy.**

## The Call Path Is the Boundary

A *bean* is an object managed by the Spring container. When Spring wraps a bean, the *target* is the object that contains your business code. A caller receives the proxy in its place. That distinction is the basis of Spring's proxy-based aspect-oriented programming, or AOP: you can apply common behavior at selected method boundaries without writing it inside each method. The behavior applied at a boundary is called *advice*.

For `@Transactional`, the advice starts or joins a database transaction as needed, calls the business method, and handles completion. It cannot do any of those things if it never receives the call. Putting `@Transactional` on a method does not insert transaction logic into that method's body.

```mermaid
flowchart TD
    A["Caller"] --> B["Broken importer proxy"]
    B --> C["Broken importer target"]
    C --> D["Direct writeInvoice"]
    A --> E["Invoice importer"]
    E --> F["Writer proxy"]
    F --> G["Transaction advice"]
    G --> H["Writer target"]
```

1. On the broken path, the **Caller** invokes `importInvoice` on the **Broken importer proxy**. The bean has a proxy because its other method, `writeInvoice`, qualifies for transaction advice.
2. The **Broken importer proxy** forwards `importInvoice` to the **Broken importer target** without transaction advice for `importInvoice`; that method has no transaction annotation.
3. The **Broken importer target** makes the **Direct writeInvoice** call on `this`. That call reaches the method body without returning through the proxy.
4. On the fixed path, the **Caller** invokes the **Invoice importer**, which coordinates the operation without opening a transaction itself.
5. The **Invoice importer** calls the **Writer proxy** through its injected writer reference. The receiver of this call is the proxy, not the writer target.
6. The **Writer proxy** runs the **Transaction advice** because this call enters on the annotated `writeInvoice` method.
7. The **Transaction advice** establishes the transaction before proceeding to the **Writer target**, so both inserts take place inside that transaction.

The broken path explains why checking only whether a bean is proxied is not enough. The first call already goes through a proxy. It just enters on a method for which no transaction advice applies. What matters is whether the call to the *annotated* method crosses that boundary.

The first question to ask during a review is therefore not “Where is `@Transactional`?” It is “What object receives the call to this method?” Start at the actual entry point, such as a scheduled import or an HTTP request handler, and follow the call until you reach the write. The same annotation can work from one entry point and do nothing from another.

**Key points**
- A proxy applies advice to a call it receives, not to every call a target makes later.
- `this.writeInvoice(...)` and `writeInvoice(...)` use the same receiver inside the target.
- Trace the call to the annotated method, not just the call into the bean.

## Make the Transaction Boundary a Bean Boundary

The example uses Spring's `JdbcTemplate`, which runs SQL through JDBC, Java's database access API. The schema allows one line per invoice to keep the experiment small. Both importers run the same two statements in the same order, so changing the call path is the only change that determines whether the header survives.

A database constraint is a rule the database checks on a write. Here, `check (quantity > 0)` forces the second insert to fail after the first one succeeds. The default connection pool leaves *auto-commit* enabled outside Spring transactions: each successful statement commits on its own. Once the header has committed, the failed line cannot undo it.

```mermaid
flowchart TD
    A["Insert invoice header"] --> B["Insert line with quantity zero"]
    B --> C["PostgreSQL rejects the line"]
    C --> D{"Same transaction for both inserts?"}
    D -->|No| E["Header remains"]
    D -->|Yes| F["Rollback removes header"]
```

1. **Insert invoice header** writes a valid row with a new ID. The first SQL statement succeeds in both versions.
2. **Insert line with quantity zero** attempts the second write using the same invoice ID.
3. **PostgreSQL rejects the line** because zero violates the quantity constraint. The line does not become permanent in either version.
4. **Same transaction for both inserts?** is the question that determines the fate of the header.
5. On **No**, **Header remains** because auto-commit already made the first write permanent.
6. On **Yes**, **Rollback removes header** because Spring abandons the transaction that contains both writes.

Use this Maven project configuration. Put each public Java type in its own file named after the type, under `src/main/java/com/example/invoicing`. The test later in the lesson goes under `src/test/java/com/example/invoicing`.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>invoice-aop</artifactId>
    <version>1.0.0</version>

    <properties>
        <java.version>25</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jdbc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.postgresql</groupId>
            <artifactId>postgresql</artifactId>
            <scope>runtime</scope>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
```

Point `src/main/resources/application.yml:1` at a disposable PostgreSQL database named `invoice_aop`. Set `INVOICE_DB_USER` and `INVOICE_DB_PASSWORD` for a role that can create the demo tables. Override `INVOICE_DB_URL` if the server is not local. The SQL initialization setting is for this exercise, not a production migration strategy.

```yaml
spring:
  datasource:
    url: "${INVOICE_DB_URL:jdbc:postgresql://localhost:5432/invoice_aop}"
    username: "${INVOICE_DB_USER}"
    password: "${INVOICE_DB_PASSWORD}"
  sql:
    init:
      mode: always
```

Put the constraints in `src/main/resources/schema.sql:1`. An application-side check could reject zero earlier, but it would not test what happens when a database write fails after an earlier write has succeeded.

```sql
create table if not exists invoices (
    id bigint primary key
);

create table if not exists invoice_lines (
    invoice_id bigint primary key references invoices(id),
    quantity integer not null check (quantity > 0)
);
```

The application enables class-based transaction proxies explicitly so you can follow one concrete implementation in the debugger. A class-based proxy is a generated subclass of the service type. The application also names its transaction manager explicitly: `JdbcTransactionManager` manages transactions for the same `DataSource` that supplies connections to `JdbcTemplate`. `javax.sql.DataSource` belongs to Java SE, not Jakarta EE.

```java
package com.example.invoicing;

import javax.sql.DataSource;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;

@SpringBootApplication
@EnableTransactionManagement(proxyTargetClass = true)
public class InvoicingApplication {

    public static void main(String[] args) {
        SpringApplication.run(InvoicingApplication.class, args);
    }

    @Bean
    JdbcTransactionManager transactionManager(DataSource dataSource) {
        return new JdbcTransactionManager(dataSource);
    }
}
```

`InvoiceStatements` keeps the SQL identical on both paths. Its job is to issue statements, not decide which work should commit together.

```java
package com.example.invoicing;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
public class InvoiceStatements {

    private final JdbcTemplate jdbc;

    public InvoiceStatements(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    void insertInvoiceWithLine(long invoiceId, int quantity) {
        jdbc.update("insert into invoices (id) values (?)", invoiceId);
        jdbc.update(
                "insert into invoice_lines (invoice_id, quantity) values (?, ?)",
                invoiceId, quantity);
    }
}
```

Here is the failure. The annotation is valid, and the method is public. The problem is the receiver on the marked line. Calling `writeInvoice` externally on the managed bean works, which makes that call a useful control in the test.

```java
package com.example.invoicing;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class BrokenInvoiceImporter {

    private final InvoiceStatements statements;

    public BrokenInvoiceImporter(InvoiceStatements statements) {
        this.statements = statements;
    }

    public void importInvoice(long invoiceId, int quantity) {
        this.writeInvoice(invoiceId, quantity); // Calls the target, not the proxy.
    }

    @Transactional
    public void writeInvoice(long invoiceId, int quantity) {
        statements.insertInvoiceWithLine(invoiceId, quantity);
    }
}
```

Give the operation that must commit together its own entry point. The importer receives the writer once through its constructor. It does not look up anything in the container when an invoice arrives.

```java
package com.example.invoicing;

import org.springframework.stereotype.Service;

@Service
public class InvoiceImporter {

    private final TransactionalInvoiceWriter writer;

    public InvoiceImporter(TransactionalInvoiceWriter writer) {
        this.writer = writer;
    }

    public void importInvoice(long invoiceId, int quantity) {
        writer.writeInvoice(invoiceId, quantity); // Enters through the injected proxy.
    }
}
```

```java
package com.example.invoicing;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class TransactionalInvoiceWriter {

    private final InvoiceStatements statements;

    public TransactionalInvoiceWriter(InvoiceStatements statements) {
        this.statements = statements;
    }

    @Transactional
    public void writeInvoice(long invoiceId, int quantity) {
        statements.insertInvoiceWithLine(invoiceId, quantity);
    }
}
```

The writer owns the promise that a header and its line commit together. The importer can own work that does not need to happen in a transaction, such as interpreting a record from a file. If the entire import entry point already consists of one short database operation, a second service may not buy you anything. Choose the boundary for the work, not for the sake of adding a proxy.

**Key points**
- A separate writer gives the caller an ordinary injected reference that crosses the proxy boundary.
- Keep the SQL identical when diagnosing a call-path problem.
- Put the transaction around the operation that must commit together.

## Under the Hood

### Startup: Build the Boundary

`@EnableTransactionManagement` uses `TransactionManagementConfigurationSelector` to select infrastructure for the default proxy mode. `AutoProxyRegistrar` registers an auto-proxy creator. An auto-proxy creator is a kind of `BeanPostProcessor`: it can replace the object exposed to other beans after Spring initializes the target. `ProxyTransactionManagementConfiguration` supplies the transaction advisor and interceptor.

An *advisor* pairs a rule for matching methods with the advice to run on a match. `BeanFactoryTransactionAttributeSourceAdvisor` uses transaction metadata to decide whether a method qualifies. `AnnotationTransactionAttributeSource` reads `@Transactional` and turns it into metadata such as propagation and rollback rules. Spring caches resolved metadata by method and target class so it does not need to inspect annotations from scratch on each invocation.

During ordinary singleton creation in this example, `AbstractAutoProxyCreator.postProcessAfterInitialization` checks whether the initialized bean needs a proxy. Both `BrokenInvoiceImporter` and `TransactionalInvoiceWriter` have an eligible method. `ProxyFactory` builds class-based proxies for them, and Spring exposes those proxies to their callers. The transaction advisor does not match `InvoiceImporter`, so that class needs no transaction proxy of its own. None of this starts an invoice transaction.

### Runtime: Intercept, Bind, and Roll Back

A method call has a *receiver*: the object on which Java invokes the method. In the fixed importer, the `writer` field holds the generated proxy. That proxy can choose the interceptors for `writeInvoice` before calling the target. In the broken importer, `this` inside `importInvoice` holds the ordinary target. Java dispatches `this.writeInvoice(...)` on that object; there is no proxy to intercept it. Neither the Java compiler nor the JVM treats `@Transactional` as an instruction to route that call elsewhere.

Here is the failing write on the fixed path. **JDBC** groups the transaction manager, the statement execution code, and the database connection so the call order stays readable.

```mermaid
sequenceDiagram
    participant C as Importer
    participant P as Writer proxy
    participant T as Tx advice
    participant W as Writer target
    participant D as JDBC
    C->>P: writeInvoice 103 0
    P->>T: Invoke interceptor
    T->>D: Begin and bind connection
    T->>W: Proceed to target
    W->>D: Insert invoice
    D-->>W: Header inserted
    W->>D: Insert invalid line
    D-->>W: Constraint failure
    W-->>T: Throw unchecked exception
    T->>D: Roll back and release
    T-->>P: Rethrow exception
    P-->>C: Propagate exception
```

1. **Importer** calls `writeInvoice(103, 0)` on **Writer proxy**. The call stays on the caller's thread; the proxy does not schedule another task.
2. **Writer proxy** routes the call through Spring's CGLIB interception code in `CglibAopProxy`. The matching interceptor chain includes `TransactionInterceptor`, shown as **Tx advice**.
3. **Tx advice** enters `TransactionInterceptor.invoke`, which calls `TransactionAspectSupport.invokeWithinTransaction`. It obtains the transaction attributes and asks the `PlatformTransactionManager` for a transaction. The default propagation, `REQUIRED`, joins an existing transaction or starts one if none exists. Here, none exists.
4. On the **JDBC** side, `JdbcTransactionManager` uses `DataSourceTransactionManager.doBegin` to obtain a connection and disable auto-commit if necessary. `TransactionSynchronizationManager` binds a `ConnectionHolder`, keyed by the `DataSource`, in a thread-local resource map. That makes the same connection available to later database calls on this thread.
5. **Tx advice** proceeds through the invocation chain to **Writer target**. The target executes its ordinary Java method body; it receives no transaction parameter.
6. **Writer target** calls the statement helper to insert the header through **JDBC**. `JdbcTemplate` obtains the connection through `DataSourceUtils`, which finds the holder already bound to this thread. **JDBC** returns success for the insert, but the header has not committed.
7. **Writer target** asks **JDBC** to insert the invalid line. `JdbcTemplate` uses the same connection again. PostgreSQL rejects the statement, and `JdbcTemplate` translates the JDBC exception into an unchecked `DataIntegrityViolationException`.
8. The exception leaves **Writer target** and reaches **Tx advice**. The default transaction rules call for rollback on `RuntimeException` and `Error`. An ordinary checked exception does not trigger rollback by default; the rules can be configured.
9. **Tx advice** asks **JDBC** to roll back. The manager calls `Connection.rollback()`, so the header is discarded too. During cleanup, it unbinds the holder, restores connection state as needed, and releases the connection back to the pool.
10. **Tx advice** rethrows the exception to **Writer proxy**, which propagates it to **Importer**. The importer learns about the failure after rollback. If the line had succeeded and the transaction were eligible to commit, the advice would have committed before returning.

On the broken path, `TransactionInterceptor` never runs for the call to `writeInvoice`. No connection holder is bound for the import. `JdbcTemplate` still runs both statements, but the first succeeds on an auto-commit connection before the second fails. The pool might hand out the same physical connection for both statements; that does not make them one transaction.

### See It Yourself

Add this top-level logging configuration to `src/main/resources/application.yml:1`, then run the test in the final section. Compare the broken entry point with the external call to its `writeInvoice` method. Both execute the two inserts. Only the external call shows transaction advice for that method and a rollback by the manager.

```yaml
logging:
  level:
    org.springframework.transaction.interceptor: TRACE
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

For a debugger check, set breakpoints in `TransactionInterceptor.invoke` and `InvoiceStatements.insertInvoiceWithLine`. Both paths reach the statements. On the broken path, the stack goes from `BrokenInvoiceImporter.importInvoice` straight to `BrokenInvoiceImporter.writeInvoice`. On the fixed path, the transaction interceptor is already on the stack when the writer target reaches the statements.

**Key points**
- Spring builds the proxy at startup; it establishes the transaction when an advised call arrives.
- The proxy and the target are different objects, even when both can be used as the service type.
- `JdbcTemplate` participates by using the connection bound to the current thread for its `DataSource`.

## Choose the Smallest Correct Boundary

Suppose the two invoice writes must be atomic. The design question is whether the work around them belongs in that same transaction. The answer determines whether you need a separate writer at all.

```mermaid
flowchart TD
    A{"Should the entire entry method be atomic?"}
    A -->|Yes| B["Advise the external entry"]
    A -->|No| C{"Is the write a separate responsibility?"}
    C -->|Yes| D["Inject a writer bean"]
    C -->|No| E["Use TransactionTemplate"]
```

1. **Should the entire entry method be atomic?** asks whether all database work in that entry point shares one commit decision.
2. On **Yes**, **Advise the external entry** puts the annotation where the caller already crosses the proxy. The inner calls need no transaction advice of their own.
3. On **No**, **Is the write a separate responsibility?** asks whether the write has a useful boundary apart from the wider import.
4. On **Yes**, **Inject a writer bean** gives that responsibility a separately advised entry point, as in `TransactionalInvoiceWriter`.
5. On **No**, **Use TransactionTemplate** keeps a small block in the same class while making the transaction explicit at the line that needs it.

If the public entry does only the database work, annotate that entry. This works because the external caller uses the managed service reference, not because the helper acquires advice.

```java
package com.example.invoicing;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class AtomicInvoiceImporter {

    private final InvoiceStatements statements;

    public AtomicInvoiceImporter(InvoiceStatements statements) {
        this.statements = statements;
    }

    @Transactional // The external call enters the transaction here.
    public void importInvoice(long invoiceId, int quantity) {
        statements.insertInvoiceWithLine(invoiceId, quantity);
    }
}
```

`TransactionTemplate` is Spring's programmatic transaction API for a block of code. It asks the manager for a transaction directly, so this option does not depend on a proxy call on the enclosing service. It defaults to `REQUIRED`, just like the annotation in this lesson. The trade-off is that the service now depends explicitly on transaction infrastructure.

```java
package com.example.invoicing;

import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

@Service
public class TemplateInvoiceImporter {

    private final InvoiceStatements statements;
    private final TransactionTemplate transactions;

    public TemplateInvoiceImporter(
            InvoiceStatements statements, PlatformTransactionManager manager) {
        this.statements = statements;
        this.transactions = new TransactionTemplate(manager);
    }

    public void importInvoice(long invoiceId, int quantity) {
        transactions.executeWithoutResult(status -> // Starts or joins at this line.
                statements.insertInvoiceWithLine(invoiceId, quantity));
    }
}
```

An outer transaction can hide the trap. If the broken importer already runs inside a caller's transaction, its SQL can use that caller's bound connection. A rollback test can then pass even though `writeInvoice` was never intercepted. The difference matters if the inner method declares `REQUIRES_NEW`, which requests an independent transaction while an existing one is suspended. A direct call does not honor that setting; it keeps running inside the outer transaction.

Fixing that call changes resource use as well as behavior. An intercepted `REQUIRES_NEW` call can need a second connection while the outer transaction still holds its first. If every worker holds one connection and waits for another from a full pool, imports can stall until connection acquisition times out. The independent transaction also cannot use locks held by the suspended one as if they were its own. Do not add `REQUIRES_NEW` just to prove that a proxy is working.

Making the outer entry transactional can be too broad for a different reason. If it inserts one invoice and then waits on a remote service before inserting the next, it can keep a database connection and locks open during the wait. Other requests then compete for resources held by code that is not doing database work. A transaction per invoice shortens that window, but changes the contract: earlier invoices can remain committed after a later invoice fails. Decide whether that partial success is acceptable before moving the boundary.

**Key points**
- Annotate the external entry if the whole operation should share one commit decision.
- An existing transaction can hide missing advice without applying the inner method's settings.
- Pick transaction scope for correctness first, then account for connection use and lock duration.

## What Self-Invocation Is NOT

Three fixes often come up in review: switch proxy types, change the method declaration, or fetch the proxy from inside the target. Only the third can change the receiver of the call, and it brings a dependency you usually do not need.

```mermaid
flowchart TD
    A["Call on the target"] --> B["Switch proxy type"]
    A --> C["Change method visibility"]
    A --> D["Fetch the current proxy"]
    B --> E["Receiver still target"]
    C --> E
    D --> F["Receiver changes with extra coupling"]
```

1. **Call on the target** is the starting problem: the unadvised call uses `this` inside the service.
2. **Switch proxy type** changes how external calls are intercepted. **Receiver still target** describes the unchanged internal call.
3. **Change method visibility** may make a method eligible for one type of proxy. **Receiver still target** explains why eligibility does not help on a direct call.
4. **Fetch the current proxy** can provide a different receiver if proxy exposure is configured and the call is already inside a suitable proxy invocation. **Receiver changes with extra coupling** is the cost: the service now relies on that invocation context.

### Not a Choice Between JDK Proxies and CGLIB

A JDK proxy implements interfaces; a CGLIB proxy subclasses the target type. Those choices affect which references callers can hold and which methods a proxy can intercept. They do not cause the target's internal calls to re-enter the proxy. The broken importer already uses CGLIB, and its direct call still misses the advice.

### Not a Visibility Fix

A subclass proxy cannot override a private method or a final method. A final method is silently not advised by that proxy, and a final class fails at startup if Spring needs to create a class-based proxy for it. Those are interception eligibility problems, separate from self-invocation. Making a method public and non-final can make an *external* call eligible. The broken `writeInvoice` is already public and non-final, which is why changing its declaration is not the answer.

### Not a Reason to Look Up Your Own Proxy

`AopContext.currentProxy()` requires proxy exposure and an active proxy invocation on the current thread. A method that depends on it can fail when called without that setup. Injecting a bean's own proxy also introduces a dependency from the bean back to itself, which can complicate creation. A separate writer or a `TransactionTemplate` makes the boundary readable from the class's declared dependencies, without requiring callers to know how the object was entered.

**Key points**
- Switching proxy types does not change the receiver of a self-invocation.
- Method eligibility and whether a call crosses the proxy are separate checks.
- Prefer a declared boundary over a service that reaches back for its own proxy.

## Putting It All Together

Test the effect that matters: which rows remain after the call. This is an integration test, meaning it runs the Spring context and the real database together. Do not annotate the test with `@Transactional`. A test-managed transaction would give the broken path a bound connection and could undo the very header the test needs to observe.

Use four distinct IDs. The external call to `BrokenInvoiceImporter.writeInvoice` is the control: it proves the annotation works on the original service when the call actually crosses the proxy. The final test checks that the fix can commit a valid invoice, not just that it leaves the database empty on failure.

```mermaid
flowchart TD
    A["Spring context test with PostgreSQL"]
    A --> B["101 via broken import"]
    A --> C["102 via external writeInvoice"]
    A --> D["103 via fixed import"]
    A --> E["104 via fixed import"]
    B --> F["One header and zero lines"]
    C --> G["Zero headers and zero lines"]
    D --> G
    E --> H["One header and one line"]
```

1. **Spring context test with PostgreSQL** injects the actual managed services and uses the schema constraint to force a failure after the first insert.
2. **101 via broken import** calls `importInvoice` with quantity zero. **One header and zero lines** is the partial write caused by bypassing transaction advice.
3. **102 via external writeInvoice** calls the annotated method on the broken bean's proxy with quantity zero. **Zero headers and zero lines** shows that the original method rolls back when called through the proxy.
4. **103 via fixed import** calls the new importer with quantity zero. It also produces **Zero headers and zero lines** because the importer enters through the writer proxy.
5. **104 via fixed import** uses quantity two. **One header and one line** confirms that the same boundary commits when both writes succeed.

```java
package com.example.invoicing;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;

@SpringBootTest
class InvoiceTransactionTest {

    private final BrokenInvoiceImporter brokenImporter;
    private final InvoiceImporter importer;
    private final JdbcTemplate jdbc;

    @Autowired
    InvoiceTransactionTest(
            BrokenInvoiceImporter brokenImporter, InvoiceImporter importer, JdbcTemplate jdbc) {
        this.brokenImporter = brokenImporter;
        this.importer = importer;
        this.jdbc = jdbc;
    }

    @Test
    void selfInvocationLeavesTheHeaderCommitted() {
        resetInvoice(101);
        assertThrows(DataIntegrityViolationException.class,
                () -> brokenImporter.importInvoice(101, 0));
        assertRows(101, 1, 0); // Observe the committed rows after the call fails.
    }

    @Test
    void externalCallToTheSameMethodRollsBack() {
        resetInvoice(102);
        assertThrows(DataIntegrityViolationException.class,
                () -> brokenImporter.writeInvoice(102, 0));
        assertRows(102, 0, 0);
    }

    @Test
    void writerBeanRollsBackBothInserts() {
        resetInvoice(103);
        assertThrows(DataIntegrityViolationException.class,
                () -> importer.importInvoice(103, 0));
        assertRows(103, 0, 0);
    }

    @Test
    void writerBeanCommitsAValidInvoice() {
        resetInvoice(104);
        importer.importInvoice(104, 2);
        assertRows(104, 1, 1);
    }

    private void resetInvoice(long invoiceId) {
        jdbc.update("delete from invoice_lines where invoice_id = ?", invoiceId);
        jdbc.update("delete from invoices where id = ?", invoiceId);
    }

    private void assertRows(long invoiceId, long expectedHeaders, long expectedLines) {
        Long headers = jdbc.queryForObject(
                "select count(*) from invoices where id = ?", Long.class, invoiceId);
        Long lines = jdbc.queryForObject(
                "select count(*) from invoice_lines where invoice_id = ?", Long.class, invoiceId);
        assertEquals(expectedHeaders, headers.longValue(), "invoice headers");
        assertEquals(expectedLines, lines.longValue(), "invoice lines");
    }
}
```

With the disposable database running and the credentials set, run:

```bash
mvn -Dtest=InvoiceTransactionTest test
```

In a code review, follow the reference that receives the annotated call. In a regression test, observe the committed state after a failure that occurs partway through the operation. Together, those two checks tell you whether the boundary you intended is the one Spring actually applies.

**Key points**
- Test through the same entry point that production uses.
- Use an external call to the same annotated method to isolate proxy bypass from a bad annotation.
- Assert committed state after failure and after success, without a test transaction masking the result.
