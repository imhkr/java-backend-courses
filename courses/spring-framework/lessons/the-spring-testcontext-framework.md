# The Spring TestContext Framework

You write a test for a transfer of 400 cents. The service debits the source account first, then discovers that the destination account does not exist. It throws the expected exception, and the test passes. But nobody checked whether the source still has its original 1,000 cents.

A transaction groups database changes so that they can be committed together or undone together. Undoing the changes is called a rollback. Your test already runs in a transaction that Spring rolls back after the test, so it leaves a clean database even if the service would leave a partial transfer in production.

You split the checks. One test uses the test’s transaction to verify that the service can move money through the configured database access code. A second test leaves transaction control to the service, then reads the stored balance after the service returns control. Now removing the service’s transaction makes the second test fail.

Both tests still need the same database, service, and transaction manager. Spring can build those objects once in an application context, the container that creates and connects objects called beans. JUnit runs the tests; Spring connects the context and its resources to the right moments in each test.

**The Spring TestContext Framework connects a test runner’s lifecycle to a Spring application context so tests can exercise configured beans with controlled setup, transactions, and cleanup.**

## Choose the Boundary You Need

A test boundary determines which parts of the system have to behave correctly for the assertion to pass. If you want to know whether a transfer rejects a negative amount, calling a Java object directly might be enough. If you want to know whether Spring undoes the debit when the credit fails, you need the call to go through the transaction proxy. A proxy is an object that receives the call before the service does and can start, commit, or roll back a transaction around it.

```mermaid
flowchart TD
    Q["Transfer behavior to verify"] --> R["Amount validation"]
    Q --> W["Rollback after a failed credit"]
    R --> U["Direct Java call"]
    W --> S["Spring-managed call and database read"]
```

1. Start at **Transfer behavior to verify** and decide what would have to break for the test to fail.
2. For **Amount validation**, a **Direct Java call** can exercise the conditional without building a Spring context.
3. For **Rollback after a failed credit**, use a **Spring-managed call and database read**. The call exercises the transaction proxy, and the read checks what the database kept after that transaction ended.

The distinction matters because `@Transactional` supplies metadata. It does not change what happens when a test constructs `new TransferService(...)` and invokes the object directly. This lesson uses a real JDBC database and Spring’s transaction infrastructure, not a substitute for either. JDBC is Java’s interface for executing SQL and managing database connections.

You still do not need to start a web server. The test boundary ends at the database, so the context contains only the service and the beans needed to run its SQL. That choice keeps the test focused: if it fails, an HTTP port, request filter, or unrelated application bean is not part of the investigation.

**Key points**
- Choose the test boundary based on what must fail when the behavior breaks.
- A direct Java call does not exercise Spring’s transaction proxy.
- To verify rollback, read the stored state after the transaction you are testing has ended.

## Build the Smallest Useful Context

The example uses H2, a database that can run in memory inside the test process. In a Java 25 project configured for JUnit Jupiter, use `org.springframework:spring-context` and `org.springframework:spring-jdbc` for the Spring code, and add `org.springframework:spring-test`, `org.junit.jupiter:junit-jupiter`, and `com.h2database:h2` to the test dependencies. Use the course’s dependency management to align the versions. No Spring Boot startup is required.

Put the schema in `src/test/resources/transfer-schema.sql`. The balance is a count of cents stored as an integer, so the test needs no rounding rules.

```sql
create table account_balance (
    account_id varchar(36) primary key,
    balance_cents bigint not null check (balance_cents >= 0)
);
```

`JdbcTemplate` is Spring’s helper for executing JDBC statements and releasing their resources. The debit checks the balance in the update itself, rather than reading the balance and then issuing an unconditional update. The missing-destination case deliberately fails after the debit, so the test can distinguish a rollback from a failure that never changed anything.

```java
package com.example.transfer;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;

public class TransferService {

    private final JdbcTemplate jdbc;

    public TransferService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public void transfer(String sourceId, String destinationId, long cents) {
        if (cents <= 0 || sourceId.equals(destinationId)) {
            throw new IllegalArgumentException("Invalid transfer");
        }

        int debited = jdbc.update("""
                update account_balance
                set balance_cents = balance_cents - ?
                where account_id = ? and balance_cents >= ?
                """, cents, sourceId, cents);
        if (debited != 1) {
            throw new IllegalArgumentException("Source missing or balance too low");
        }

        int credited = jdbc.update("""
                update account_balance
                set balance_cents = balance_cents + ?
                where account_id = ?
                """, cents, destinationId);
        if (credited != 1) {
            throw new IllegalArgumentException("Destination account not found");
        }
    }
}
```

The test configuration names its beans explicitly. A transaction manager is the component that starts and finishes transactions. Here, `DataSourceTransactionManager` manages transactions for the same `DataSource` that `JdbcTemplate` uses to obtain connections. `@EnableTransactionManagement` installs the infrastructure that acts on `@Transactional`.

```java
package com.example.transfer;

import javax.sql.DataSource;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.embedded.EmbeddedDatabase;
import org.springframework.jdbc.datasource.embedded.EmbeddedDatabaseBuilder;
import org.springframework.jdbc.datasource.embedded.EmbeddedDatabaseType;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;

@Configuration(proxyBeanMethods = false)
@EnableTransactionManagement(proxyTargetClass = true)
class TransferTestConfig {

    @Bean(destroyMethod = "shutdown")
    EmbeddedDatabase dataSource() {
        return new EmbeddedDatabaseBuilder()
                .generateUniqueName(true)
                .setType(EmbeddedDatabaseType.H2)
                .addScript("classpath:transfer-schema.sql")
                .build();
    }

    @Bean
    JdbcTemplate jdbcTemplate(DataSource dataSource) {
        return new JdbcTemplate(dataSource);
    }

    @Bean
    PlatformTransactionManager transactionManager(DataSource dataSource) {
        return new DataSourceTransactionManager(dataSource);
    }

    @Bean
    TransferService transferService(JdbcTemplate jdbc) {
        return new TransferService(jdbc);
    }
}
```

`javax.sql.DataSource` belongs to Java SE; it is not a legacy Jakarta EE import. The arrows below mean “uses at runtime,” not “starts before.”

```mermaid
flowchart TD
    T["JUnit test"] --> S["TransferService proxy"]
    S --> B["TransferService"]
    S --> M["Transaction manager"]
    B --> J["JdbcTemplate"]
    J --> D["H2 DataSource"]
    M --> D
```

1. The **JUnit test** receives the **TransferService proxy**, so its service call takes the same route as a call from another Spring bean.
2. The **TransferService proxy** uses the **Transaction manager** to establish the transaction boundary and invokes **TransferService** to do the work.
3. **TransferService** sends its debit and credit statements through **JdbcTemplate**.
4. **JdbcTemplate** and the **Transaction manager** use the same **H2 DataSource**. This lets the statements use the connection associated with the transaction instead of committing independently.

A fixture is the data a test arranges before exercising the behavior. This helper allocates new account identifiers for each test instance. It can delete those exact rows when a test chooses not to use automatic rollback.

```java
package com.example.transfer;

import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;

final class TransferRows {

    private final JdbcTemplate jdbc;
    private final String sourceId = UUID.randomUUID().toString();
    private final String destinationId = UUID.randomUUID().toString();

    TransferRows(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    String sourceId() {
        return sourceId;
    }

    String destinationId() {
        return destinationId;
    }

    void insert(String accountId, long cents) {
        jdbc.update("insert into account_balance values (?, ?)", accountId, cents);
    }

    long balance(String accountId) {
        return jdbc.queryForObject(
                "select balance_cents from account_balance where account_id = ?",
                Long.class, accountId);
    }

    long count() {
        return jdbc.queryForObject(
                "select count(*) from account_balance where account_id in (?, ?)",
                Long.class, sourceId, destinationId);
    }

    void delete() {
        jdbc.update("delete from account_balance where account_id in (?, ?)",
                sourceId, destinationId);
    }
}
```

`@SpringJUnitConfig` combines two instructions: register Spring’s JUnit Jupiter extension and use the named Spring configuration. The extension is the adapter that receives JUnit’s lifecycle callbacks. An `@Autowired` test constructor asks it to resolve the constructor arguments from the context.

Here, `@Transactional` on the **test class** asks TestContext to start a transaction for the test. That transaction is distinct from the transaction boundary declared on the **service method**. `@AfterTransaction` runs after the test-managed transaction ends, so it can check that the fixture rows did not survive rollback.

```java
package com.example.transfer;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.junit.jupiter.SpringJUnitConfig;
import org.springframework.test.context.transaction.AfterTransaction;
import org.springframework.test.context.transaction.TestTransaction;
import org.springframework.transaction.annotation.Transactional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

@SpringJUnitConfig(TransferTestConfig.class)
@Transactional
class TransferSpringTest {

    private final TransferService transfers;
    private final TransferRows rows;

    @Autowired
    TransferSpringTest(TransferService transfers, JdbcTemplate jdbc) {
        this.transfers = transfers;
        this.rows = new TransferRows(jdbc);
    }

    @BeforeEach
    void seedAccounts() {
        assertTrue(TestTransaction.isActive());
        rows.insert(rows.sourceId(), 1_000L);
        rows.insert(rows.destinationId(), 0L);
    }

    @Test
    void transfersCentsBetweenAccounts() {
        transfers.transfer(rows.sourceId(), rows.destinationId(), 400L);
        assertEquals(600L, rows.balance(rows.sourceId()));
        assertEquals(400L, rows.balance(rows.destinationId()));
    }

    @AfterTransaction
    void fixtureRowsWereRolledBack() {
        assertEquals(0L, rows.count());
    }
}
```

This test shows that the configured service executes both updates and that the test fixture rolls back. It does not show that a production caller without a transaction gets the same safety on failure.

**Key points**
- `@SpringJUnitConfig` installs the Jupiter integration and selects the context configuration.
- Give the transaction manager and `JdbcTemplate` the same `DataSource`.
- An assertion inside a test transaction can see writes that never commit.

## Under the Hood

### From the annotation to a test instance

JUnit discovers the extension registered by `@SpringJUnitConfig`. `SpringExtension` translates JUnit callbacks into calls to `TestContextManager`, which coordinates Spring’s work for the test class. The manager holds a `TestContext`, a record of the current test and a way to obtain its application context. It also calls ordered `TestExecutionListener` instances at lifecycle boundaries. Each listener handles a concern such as dependency injection or test transactions.

```mermaid
sequenceDiagram
    participant J as JUnit
    participant E as Extension
    participant M as Manager
    participant T as TestContext
    participant C as Cache delegate
    participant L as Loader
    J->>E: Before all callback
    E->>M: Notify beforeTestClass
    loop Each constructor parameter
        J->>E: Resolve parameter
        E->>M: Get TestContext
        M-->>E: TestContext
        E->>T: Request application context
        T->>C: Load context for merged configuration
        alt Cache miss
            C->>L: Load context
            L-->>C: Refreshed context
            C->>C: Cache context
        else Cache hit
            C->>C: Reuse cached context
        end
        C-->>T: Return context
        T-->>E: Return context
        E->>E: Resolve dependency from bean factory
        E-->>J: Supply argument
    end
    J->>J: Construct test instance
    J->>E: Post-process test instance
    E->>M: Notify prepareTestInstance
```

1. With the default per-method lifecycle, **JUnit** calls the **Extension**’s before-all callback before constructing the test instance. The **Extension** obtains a **Manager** and calls `beforeTestClass`.
2. For each constructor parameter, **JUnit** asks the **Extension** to resolve it. The **Extension** obtains the **Manager**’s **TestContext**, which delegates the application-context request to the **Cache delegate**.
3. On a cache miss, the **Cache delegate** uses the **Loader** to build and refresh the context, then caches it. On a hit, it reuses the cached context.
4. The **Cache delegate** returns the context through the **TestContext** to the **Extension**. The **Extension** resolves the parameter from the bean factory. Once **JUnit** has both arguments, it constructs the test instance.
5. **JUnit** then asks the **Extension** to post-process the constructed instance. The **Extension** calls `prepareTestInstance` on the **Manager**, giving listeners a chance to prepare that object.

For this configuration, `DefaultTestContextBootstrapper` builds a `MergedContextConfiguration`. This is the effective recipe for loading the context, including the configuration classes and any active profiles or test property declarations that affect it. The recipe serves as a cache key. Two test classes can use the same context if their effective recipes compare equal; the test class name alone does not make the recipes different.

`DefaultTestContext` delegates context loading to `DefaultCacheAwareContextLoaderDelegate`, which looks for the recipe in a `ContextCache`. The default cache implementation is `DefaultContextCache`. The cache holds application contexts in the test JVM, the process running the Java tests. It does not hold test instances or transaction records, and separate JVMs cannot share it.

On a miss, the standard loader for this annotation-based configuration, `AnnotationConfigContextLoader`, registers `TransferTestConfig` in a `GenericApplicationContext` and the loading process refreshes the context. Refreshing processes the configuration and creates the non-lazy singleton beans, meaning beans created once for that context. H2 runs the schema script when its database bean is built. Spring creates the transaction proxy as part of building the service bean. Neither operation needs to happen again for the next method that uses this context.

JUnit resolves each test constructor parameter separately. Spring’s `ParameterResolutionDelegate` resolves the dependency against the context’s bean factory; for `TransferService`, the resolved bean is the proxy. Later, `DependencyInjectionTestExecutionListener` can perform injection on the existing test instance, such as on annotated fields. It does not construct a second test object. In this example, the constructor already supplied the dependencies.

### From the test callback to rollback

After the instance exists, JUnit’s before-each extension callback reaches `TestContextManager.beforeTestMethod`. That name can be misleading: the callback runs **before** JUnit calls your `@BeforeEach` method. This is why the fixture can insert rows into a test transaction that already exists.

```mermaid
sequenceDiagram
    participant J as JUnit
    participant E as SpringExtension
    participant M as TestContextManager
    participant T as Tx listener
    participant X as Transaction manager
    participant F as Test instance
    participant S as Service proxy
    participant B as TransferService target
    participant D as Database
    J->>E: Before each callback
    E->>M: beforeTestMethod
    M->>T: beforeTestMethod
    T->>X: Start test transaction
    X->>D: Obtain JDBC connection and disable auto-commit if needed
    J->>F: Invoke @BeforeEach
    F->>D: Insert fixture rows via JdbcTemplate
    J->>F: Invoke test method
    F->>S: Call transfer
    S->>X: Request REQUIRED participation via TransactionInterceptor
    S->>B: Invoke transfer on target
    B->>D: Debit and credit via JdbcTemplate
    B-->>S: Return
    S-->>F: Return without committing the test transaction
    F->>D: Read balances via JdbcTemplate
    opt @AfterEach methods exist
        J->>F: Invoke @AfterEach
    end
    J->>E: After each callback
    E->>M: afterTestMethod
    M->>T: afterTestMethod
    T->>X: End test transaction with rollback
    X->>D: Roll back JDBC connection
    X-->>T: Rollback and cleanup complete
    T->>F: Invoke @AfterTransaction
    F->>D: Count fixture rows via JdbcTemplate
```

1. **JUnit** calls Spring’s extension before `@BeforeEach`. The extension calls the **Manager**, which dispatches `beforeTestMethod` to the **Tx listener**.
2. The **Tx listener** uses the transaction manager to establish a test transaction for the **Database**, so the work that follows can share one connection.
3. **JUnit** runs `@BeforeEach`. The fixture inserts two rows into the **Database** through `JdbcTemplate` on that connection.
4. **JUnit** runs the test, which calls the **Service proxy**. The proxy joins the existing transaction and invokes the service; the debit and credit go to the **Database** on the same connection.
5. The test reads both balances from the **Database** before the transaction ends. Those reads see the writes made in that transaction.
6. After any `@AfterEach` methods, **JUnit** reaches the extension’s after-each callback. The **Manager** dispatches `afterTestMethod` to the **Tx listener**, which rolls back the transaction through the transaction manager.
7. The **Tx listener** invokes `@AfterTransaction`. The fixture queries the **Database** outside the ended transaction and finds no rows for those account identifiers.

The **Tx listener** is `TransactionalTestExecutionListener`. It finds the test’s transaction metadata, selects the `PlatformTransactionManager`, and starts the transaction on the test thread. `DataSourceTransactionManager` obtains a JDBC connection and disables auto-commit if needed. Auto-commit is the connection mode in which each statement commits on its own. The manager binds a `ConnectionHolder` to the current thread through `TransactionSynchronizationManager`, using the `DataSource` as the resource key.

On the service call, `TransactionInterceptor` applies the method’s transaction metadata. The default propagation rule, `REQUIRED`, means “join an existing transaction or start one if none exists.” Here it joins. `JdbcTemplate` obtains its connection through `DataSourceUtils`, which finds the holder for that `DataSource` on the current thread. Returning successfully from `transfer` does not commit the outer test transaction.

JUnit also exposes callbacks immediately before and after the test body. Spring forwards them as `beforeTestExecution` and `afterTestExecution`; they do not enclose `@BeforeEach` or `@AfterEach`. The test transaction uses the wider interval. The manager calls listeners in order for setup and in reverse order for teardown, so resources opened by an earlier listener can remain available while later listeners clean up. At the end of the class, Spring dispatches `afterTestClass`; that callback does not ordinarily close a reusable cached context.

### See It Yourself

Set the `org.springframework.test.context.cache` logger to `DEBUG` in your test logging configuration to see cache statistics. Run two classes using `TransferTestConfig` in the same JVM and look for reuse rather than a fresh context for each class.

For the transaction path, put breakpoints in `TransactionalTestExecutionListener.beforeTestMethod`, `DataSourceTransactionManager.doBegin`, `TransactionInterceptor.invoke`, and `DataSourceTransactionManager.doRollback`. In `TransferSpringTest`, you should reach `doBegin` before `seedAccounts`. The service call reaches `TransactionInterceptor.invoke` but does not start a second transaction. `doRollback` runs before `fixtureRowsWereRolledBack`.

**Key points**
- The context cache stores application contexts, not test instances or database snapshots.
- Constructor resolution can trigger context loading before `prepareTestInstance`.
- A test-managed transaction surrounds `@BeforeEach`, the test body, and `@AfterEach`.
- Spring’s JDBC transaction manager makes connection reuse possible through thread-bound state.

## Keep Test Cleanup from Hiding a Production Bug

Suppose someone removes `@Transactional` from `transfer`. In a caller with no surrounding transaction, the debit can commit on its own before the credit fails. In a transactional test, the test has already supplied the missing transaction. The same service code can fail safely in the suite and fail unsafely in production.

```mermaid
flowchart TD
    A["Failure after debit"] --> B["Test owns the transaction"]
    A --> C["Service is responsible for the transaction"]
    B --> D["Exception assertion passes"]
    D --> E["Test listener rolls back"]
    C --> F["Service call ends"]
    F --> G["Read stored source balance"]
```

1. Both paths start with **Failure after debit**: the source update succeeds, but the destination row is absent.
2. When **Test owns the transaction**, the **Exception assertion passes** because the service reports the missing destination. The **Test listener rolls back** afterward, which can hide the absence of the service’s own transaction boundary.
3. When **Service is responsible for the transaction**, there is no outer test transaction. After **Service call ends**, **Read stored source balance** checks the result a later caller would see. An unchanged balance is the behavior the test needs to prove.

The following is a valid exception test, but it is the wrong test for a requirement about persisted state. Even checking the exact exception does not make it a rollback test.

```java
package com.example.transfer;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.junit.jupiter.SpringJUnitConfig;
import org.springframework.transaction.annotation.Transactional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

@SpringJUnitConfig(TransferTestConfig.class)
@Transactional // Wrong boundary for proving that the service starts a transaction.
class TransferExceptionOnlyTest {

    private final TransferService transfers;
    private final TransferRows rows;

    @Autowired
    TransferExceptionOnlyTest(TransferService transfers, JdbcTemplate jdbc) {
        this.transfers = transfers;
        this.rows = new TransferRows(jdbc);
    }

    @Test
    void reportsTheMissingDestination() {
        rows.insert(rows.sourceId(), 1_000L);

        var failure = assertThrows(IllegalArgumentException.class,
                () -> transfers.transfer(rows.sourceId(), rows.destinationId(), 400L));
        assertEquals("Destination account not found", failure.getMessage());
    }
}
```

The boundary test leaves off the test-level `@Transactional`. With this configuration, the fixture insert commits independently. The service proxy starts a transaction, the service throws `IllegalArgumentException`, and the proxy rolls back before the exception reaches the test. Spring’s default rollback rules cover `RuntimeException` and `Error`; `IllegalArgumentException` is a `RuntimeException`.

```java
package com.example.transfer;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.junit.jupiter.SpringJUnitConfig;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

@SpringJUnitConfig(TransferTestConfig.class)
class TransferBoundaryTest {

    private final TransferService transfers;
    private final TransferRows rows;

    @Autowired
    TransferBoundaryTest(TransferService transfers, JdbcTemplate jdbc) {
        this.transfers = transfers;
        this.rows = new TransferRows(jdbc);
    }

    @Test
    void missingDestinationLeavesTheSourceBalanceUnchanged() {
        try {
            rows.insert(rows.sourceId(), 1_000L);

            var failure = assertThrows(IllegalArgumentException.class,
                    () -> transfers.transfer(rows.sourceId(), rows.destinationId(), 400L));
            assertEquals("Destination account not found", failure.getMessage());
            assertEquals(1_000L, rows.balance(rows.sourceId())); // Read after rollback.
        }
        finally {
            rows.delete();
        }
    }
}
```

Without the service annotation, the balance assertion would read 600 instead of 1,000 with this setup. The `finally` block removes only the fixture’s own rows even when an assertion fails. That matters when tests run in parallel: a table-wide delete could remove another test’s fixture, even though the classes themselves never share a Java field.

This test is intentionally not a contention test. In PostgreSQL, two transfers in opposite directions can each hold a lock on their source row while waiting for the other row. The database can detect the resulting deadlock and abort one transaction. Distinct fixture IDs avoid that interference in the suite, but they also mean the test cannot expose it. If your service must handle concurrent transfers on the same accounts, test that behavior separately against the database you deploy.

**Key points**
- A green rollback-based fixture test can hide missing service transaction management.
- Verify stored state outside the transaction whose behavior you are testing.
- Scope cleanup to owned rows; test database contention separately.

## What the Spring TestContext Framework Is NOT

```mermaid
flowchart TD
    F["TestContext provides lifecycle integration"] --> A["Not a packaged application launch"]
    F --> B["Not a fresh environment per method"]
    F --> C["Not a transaction across threads"]
```

1. **TestContext provides lifecycle integration**: it connects the configured context and its listeners to the test runner.
2. **Not a packaged application launch** means the context only starts what you configure it to start. This example has no network endpoint.
3. **Not a fresh environment per method** means a new test object can still receive the same singleton beans and use the same database as another test.
4. **Not a transaction across threads** means work handed to another thread does not inherit the test thread’s JDBC connection.

### Not a Packaged Application Launch

The example tests Spring wiring and JDBC behavior. It does not test whether a packaged application starts with deployment secrets, listens on the expected port, or reaches the production database. Use a test that actually launches the packaged application for those questions. Paying that startup cost for every transaction test makes the suite slower without making a balance assertion more precise.

### Not a Fresh Environment Per Method

JUnit Jupiter normally creates a fresh test instance per method. That resets the test’s fields, not the singleton beans in a cached context. If a test changes a singleton’s configuration or writes to a resource outside its rollback boundary, a later test can observe the change.

`@DirtiesContext` tells Spring not to reuse a context a test has made unsuitable for reuse. It is an escape hatch for context state, not a substitute for deleting committed fixture rows. Rebuilding the context costs startup time and does not undo changes to an external database. Prefer scoped fixtures and avoid changing shared bean state; otherwise a suite that passes one class at a time can fail when run together.

### Not a Transaction Across Threads

A preemptive timeout tries to enforce a deadline by running the callback on a different thread. With JUnit’s `assertTimeoutPreemptively`, that callback does not see the transaction resources bound to the test thread. Check those resources with `TransactionSynchronizationManager`. `TestTransaction` keeps its state in an inheritable thread-local, so it can still report the test transaction as active on the worker thread. The following demonstration checks the boundary without writing rows that might escape rollback. `assertTimeout` keeps the callback on the calling thread, but reports an overrun only after the callback finishes.

```java
package com.example.transfer;

import java.time.Duration;

import org.junit.jupiter.api.Test;
import org.springframework.test.context.junit.jupiter.SpringJUnitConfig;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTimeout;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;
import static org.junit.jupiter.api.Assertions.assertTrue;

@SpringJUnitConfig(TransferTestConfig.class)
@Transactional
class TransferThreadBoundaryTest {

    @Test
    void preemptiveTimeoutMovesWorkOutsideTheTestTransaction() {
        assertTrue(TransactionSynchronizationManager.isActualTransactionActive());

        assertTimeoutPreemptively(Duration.ofSeconds(5),
                () -> assertFalse(TransactionSynchronizationManager.isActualTransactionActive())); // Wrong for rollback-scoped writes.
    }

    @Test
    void ordinaryTimeoutKeepsWorkInsideTheTestTransaction() {
        assertTimeout(Duration.ofSeconds(5),
                () -> assertTrue(TransactionSynchronizationManager.isActualTransactionActive())); // Same thread as the test.
    }
}
```

The same limit applies when an executor runs the work on another thread or when the test sends an HTTP request to a server in this setup. A server request can use its own transaction, but it does not join the client test’s transaction. If your aim is to bound a database wait rather than measure elapsed time, set a timeout at the resource doing the waiting and plan cleanup for any work that commits independently.

**Key points**
- TestContext starts what you configure, not necessarily what you deploy.
- New test instances do not reset cached beans or external resources.
- JDBC test transactions stay on the thread that started them.

## Putting It All Together

```mermaid
flowchart LR
    U["Test direct Java rules"] --> W["Test Spring wiring"]
    W --> B["Test service transaction boundary"]
    B --> P["Test deployment and contention separately"]
```

1. **Test direct Java rules** without Spring when the answer depends only on ordinary Java logic.
2. Move to **Test Spring wiring** when the answer depends on configured beans working together. `TransferSpringTest` uses rollback to keep that check isolated.
3. Add **Test service transaction boundary** when the answer depends on what survives a failed call. `TransferBoundaryTest` gives the service transaction control and reads the result afterward.
4. **Test deployment and contention separately** when the behavior depends on process startup, a deployed database, or overlapping work on the same rows.

Run the two complementary tests together from your Maven project:

```bash
mvn -Dtest=TransferSpringTest,TransferBoundaryTest test
```

The success test checks that the transfer produces balances of 600 and 400 cents inside its transaction. The failure test checks that a missing destination leaves the stored source balance at 1,000 cents. To see why both matter, temporarily remove `@Transactional` from the service method and rerun them. The success test still has a transaction supplied by the test; the boundary test now detects the committed debit. Restore the annotation after the check.

The habit to keep is simple: decide who should own the transaction before deciding whether the test should have one. If the test owns it, automatic rollback is useful cleanup. If the service is supposed to own it, the test should stand outside that boundary and check the result.

**Key points**
- Run focused context tests and transaction-boundary tests together; they answer different questions.
- Share configuration where it is identical, and isolate the state each test writes.
- Assert the outcome at the boundary a production caller actually crosses.
