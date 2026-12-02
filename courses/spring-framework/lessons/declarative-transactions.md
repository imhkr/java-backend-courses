# Declarative Transactions

Account `10` has 10,000 cents. Account `20` has 2,500 cents. A customer asks to move 1,500 cents from `10` to `20`. Your service subtracts the money, then the second database update fails. The customer sees an error, but account `10` is already down to 8,500 cents.

The problem is that the database treated the two updates as separate units of work. With auto-commit enabled, each successful statement is committed on its own. A commit makes the change permanent; an error in a later statement cannot undo it.

Put both updates in one database transaction and the outcome changes. The database either commits both updates or rolls the transaction back, discarding both updates. This all-or-nothing property is called **atomicity**.

You could open a connection, turn off auto-commit, and write the commit, rollback, and cleanup logic yourself. Instead, you want the transfer method to say where the transaction starts and let Spring manage how it ends.

**A declarative transaction is a unit of work whose boundary and rollback rules you specify in metadata such as `@Transactional`, so Spring can apply those rules around a method call.**

## Choose the Boundary Around the Business Operation

The question is not “Which SQL statement needs a transaction?” PostgreSQL already runs each statement in a transaction. The question is “Which statements must have one outcome?” For a transfer, the answer is the debit and the credit. The boundary belongs on the service method that owns both, not on each individual update.

```mermaid
flowchart TD
    A["Transfer request"] --> B["Debit account 10"]
    B --> C["Credit account 20"]
    B --> D["Roll back"]
    C --> D
    C --> E["Commit"]
    D --> F["Balances remain unchanged"]
    E --> G["Both balances change"]
```
1. **Transfer request** starts one unit of work and attempts **Debit account 10**.
2. If **Debit account 10** succeeds, the service attempts **Credit account 20** in the same transaction.
3. If **Debit account 10** fails, the service skips the credit and asks the database to **Roll back**. If **Credit account 20** fails, the service asks the database to **Roll back** the debit as well.
4. If **Credit account 20** succeeds, the service can **Commit**. A successful commit makes both updates permanent.
5. **Balances remain unchanged** means this transfer leaves no changes behind after rollback. **Both balances change** means the committed debit and credit are visible to subsequent transactions, subject to their isolation rules.

Atomicity does not tell you whether a debit is valid. Imagine two requests each trying to spend 7,000 cents from the same 10,000-cent account. A plain read followed by an unconditional subtraction gives both requests a chance to decide that the balance is sufficient. In this lesson, the `UPDATE` itself checks the available balance. Under PostgreSQL’s default `READ COMMITTED` isolation, a competing update waits for the first updater and then rechecks the condition against the updated row. Isolation is the set of rules for how transactions interact while they run concurrently.

Atomicity also does not tell you whether the caller knows the outcome. If the network disconnects while the database is acknowledging a commit, the caller might see an error even though both balances changed. Retrying that request as a new transfer can move the money twice. A production transfer API needs a stable request identifier and a way to record or retrieve its outcome. The two-row example below shows the transaction boundary, not a complete payments system.

**Key points**
- Put the transaction around the business operation that must succeed or fail as one unit.
- Atomicity prevents partial changes; it does not enforce business rules or prevent duplicate requests.
- Make correctness conditions part of the database write when concurrent requests can invalidate an earlier read.

## Write the Transfer and Its Rollback Rules

Use `spring-boot-starter-jdbc` and the PostgreSQL JDBC driver, `org.postgresql:postgresql`. JDBC is the Java API for working with a relational database connection. `JdbcClient` is Spring’s interface for running JDBC operations with bound parameters. The transaction manager is the component that begins, commits, and rolls back transactions; this example selects `JdbcTransactionManager` explicitly so the implementation matches the walkthrough.

Put the following types in `com.example.transfer`, each in its own file. `@SpringBootApplication` discovers the service in that package, and `@EnableTransactionManagement` explicitly enables annotation-driven transactions. Boot supplies a `DataSource`, which provides connections, and a `JdbcClient`. The manager and the client must use the same `DataSource` for the two updates to participate in the same transaction.

```java
package com.example.transfer;

import javax.sql.DataSource;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;

@SpringBootApplication
@EnableTransactionManagement
public class TransferApplication {

    public static void main(String[] args) {
        SpringApplication.run(TransferApplication.class, args);
    }

    @Bean
    JdbcTransactionManager transactionManager(DataSource dataSource) {
        return new JdbcTransactionManager(dataSource);
    }
}
```

`javax.sql.DataSource` is part of Java SE, not a legacy Jakarta EE import. Configure the database and enable SQL initialization for this local exercise:

```yaml
spring:
  datasource:
    url: "jdbc:postgresql://localhost:5432/transfers"
    username: "${TRANSFER_DB_USER}"
    password: "${TRANSFER_DB_PASSWORD}"
  sql:
    init:
      mode: always
```

Point the application at an empty local database named `transfers`. Put this fixture in `src/main/resources/schema.sql`. It is intended for a fresh database; use versioned migrations and manage test data separately in a deployed application.

```sql
CREATE TABLE account (
    id bigint PRIMARY KEY,
    balance_cents bigint NOT NULL CHECK (balance_cents >= 0)
);

INSERT INTO account (id, balance_cents)
VALUES (10, 10000), (20, 2500);
```

`TransferRejectedException` is a checked exception: Java requires the caller to catch it or declare it. Use it to tell the caller the request was rejected for a business reason, such as insufficient funds or a missing account. The fact that it is checked matters to the default rollback policy.

```java
package com.example.transfer;

public class TransferRejectedException extends Exception {

    public TransferRejectedException(String message) {
        super(message);
    }
}
```

The ledger component owns the SQL but does not declare a transaction. The service defines which calls belong together. `update()` returns the number of affected rows. Because `id` is the primary key, either update can affect at most one row.

```java
package com.example.transfer;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;

@Component
public class AccountLedger {

    private final JdbcClient jdbc;

    public AccountLedger(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public void post(long fromId, long toId, long cents)
            throws TransferRejectedException {
        if (cents <= 0 || fromId == toId) {
            throw new IllegalArgumentException(
                    "Use distinct accounts and a positive amount");
        }

        int debited = jdbc.sql("""
                UPDATE account
                SET balance_cents = balance_cents - :cents
                WHERE id = :id AND balance_cents >= :cents
                """) // Check funds in the same statement that subtracts them.
                .param("id", fromId)
                .param("cents", cents)
                .update();

        if (debited != 1) {
            throw new TransferRejectedException(
                    "Source account is missing or has insufficient funds: " + fromId);
        }

        int credited = jdbc.sql("""
                UPDATE account
                SET balance_cents = balance_cents + :cents
                WHERE id = :id
                """)
                .param("id", toId)
                .param("cents", cents)
                .update();

        if (credited != 1) {
            throw new TransferRejectedException(
                    "Destination account is missing: " + toId);
        }
    }
}
```

The main pitfall is assuming that **any** exception escaping a transactional method triggers rollback. Here is the wrong service. It is intentionally not registered as a component; to observe its behavior, register it as a Spring bean and call that bean. Constructing it directly would demonstrate a different problem: there would be no transaction proxy.

```java
package com.example.transfer;

import org.springframework.transaction.annotation.Transactional;

public class DefaultRollbackTransferService {

    private final AccountLedger ledger;

    public DefaultRollbackTransferService(AccountLedger ledger) {
        this.ledger = ledger;
    }

    @Transactional // Wrong here: the checked rejection does not trigger rollback.
    public void transfer(long fromId, long toId, long cents)
            throws TransferRejectedException {
        ledger.post(fromId, toId, cents);
    }
}
```

Now try `transfer(10, 99, 1_500)` under the default policy, with no existing transaction. Account `99` does not exist. Updating zero rows is valid SQL, so the database transaction is still able to commit. The method throws `TransferRejectedException`, but the default rule tells Spring to commit. The caller sees the exception and account `10` ends up at 8,500 cents, with no corresponding credit.

Declare the checked exception as a rollback condition in the real service. `rollbackFor` names an exception type and also covers its subclasses.

```java
package com.example.transfer;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class TransferService {

    private final AccountLedger ledger;

    public TransferService(AccountLedger ledger) {
        this.ledger = ledger;
    }

    @Transactional(rollbackFor = TransferRejectedException.class) // Roll back the debit on rejection.
    public void transfer(long fromId, long toId, long cents)
            throws TransferRejectedException {
        ledger.post(fromId, toId, cents);
    }
}
```

```mermaid
flowchart TD
    A["Transfer method exits"] --> B["Normal return"]
    A --> C["RuntimeException or Error"]
    A --> D["Checked exception"]
    B --> E["Request commit"]
    C --> F["Request rollback"]
    D --> G["Matches rollbackFor"]
    G -->|"Yes"| F
    G -->|"No"| E
```
1. When the **Transfer method exits**, the transaction interceptor distinguishes **Normal return**, **RuntimeException or Error**, and **Checked exception**.
2. On **Normal return**, the interceptor will **Request commit**. That request is not a guarantee of success: the transaction may already be marked for rollback, or the commit itself may fail.
3. On **RuntimeException or Error**, the default rule is to **Request rollback**.
4. On **Checked exception**, Spring checks **Matches rollbackFor** in this example, which keeps the default policy for other exceptions. **Yes** leads to **Request rollback**; **No** leads to **Request commit**. If completion succeeds, the original exception still reaches the caller either way.

A checked exception needs a matching rollback rule **under the default policy**. Since Spring Framework 6.2, you can instead change the application default with `@EnableTransactionManagement(rollbackOn = RollbackOn.ALL_EXCEPTIONS)`, using `RollbackOn` from `org.springframework.transaction.annotation`. That default rolls back for checked exceptions too, except where a more specific transaction rule says otherwise. Use a local `rollbackFor` when the rollback decision expresses the contract of one operation. An application-wide policy changes the behavior of other transaction boundaries as well, including methods that intentionally commit before reporting a checked exception.

**Key points**
- By default, Spring rolls back on `RuntimeException` and `Error`, not on checked exceptions.
- Use `rollbackFor` when a specific checked exception means the operation must leave no changes.
- A method can throw an exception even though its database updates committed.
- A zero-row update is not a SQL error; check its result when your business operation depends on it.

## Under the Hood

A proxy is an object that stands in front of another object and intercepts calls. A target is the object that contains the business method. In Spring’s default transaction mode, `@Transactional` is metadata on the target method. It takes effect when a caller invokes that method through its Spring proxy.

### What Spring Builds at Startup

1. `@EnableTransactionManagement` imports the configuration for proxy-based transactions. `ProxyTransactionManagementConfiguration` supplies the infrastructure advisor and `TransactionInterceptor`. An advisor pairs a rule for **which methods match** with the interceptor that decides **what happens around a matching call**.
2. The `BeanFactoryTransactionAttributeSourceAdvisor` uses a `TransactionAttributeSource` to identify transactional methods. For annotations, `AnnotationTransactionAttributeSource` reads metadata such as `rollbackFor` and represents it as transaction attributes. It caches lookup results by method and target class, so a repeating request does not need to parse the annotation again.
3. Spring’s auto-proxy creation infrastructure examines beans for applicable advisors. The managed `TransferService` is eligible because its `transfer` method matches. Since this service implements no interface, Spring creates a class-based proxy that can intercept the public, non-final `transfer` method. Other beans receive that proxy when they inject `TransferService`.
4. Spring builds the interceptor, the proxy, and the transaction manager at startup. It does **not** start the business transaction for a future transfer at startup. A call determines the transaction scope at runtime and may join one that already exists.

### What Happens on the Calling Thread

This trace assumes there is no transaction already running and the service uses the default propagation, `REQUIRED`. Propagation is the rule for what to do if a call arrives with an existing transaction. `REQUIRED` joins one if present and starts one otherwise.

```mermaid
sequenceDiagram
    participant C as Caller
    participant P as Proxy
    participant M as Manager
    participant S as Service
    participant D as DB
    C->>P: transfer 10 to 20
    P->>M: Get transaction
    M->>M: Acquire and bind connection
    P->>S: Invoke target method
    S->>D: Debit using bound connection
    S->>D: Credit using bound connection
    alt Target returns
        P->>M: Request commit
        M->>D: Commit connection
    else Target throws rollback match
        P->>M: Request rollback
        M->>D: Roll back connection
    else Target throws no rollback match
        P->>M: Request commit
        M->>D: Commit connection
    end
    M->>M: Unbind and release
    P-->>C: Return or throw
```
1. **Caller** invokes `transfer` on **Proxy**. `TransactionInterceptor.invoke()` delegates to `TransactionAspectSupport.invokeWithinTransaction()`. It resolves the method’s transaction attributes and the configured transaction manager, then asks **Manager** for a transaction.
2. **Manager** is `JdbcTransactionManager`, which inherits JDBC transaction handling from `DataSourceTransactionManager`. The transaction manager’s `getTransaction()` checks for a transaction already associated with the calling thread. In this trace there is none, so `DataSourceTransactionManager.doBegin()` obtains a connection from the `DataSource`, disables auto-commit if needed, and binds a `ConnectionHolder` to the thread.
3. **Proxy** invokes **Service**, the target `TransferService`. The interceptor retains a `TransactionStatus` for this invocation. That status tracks matters such as whether the call started a new transaction, which determines whether this boundary owns the physical commit.
4. **Service** calls `AccountLedger`, which sends the debit to **DB** through `JdbcClient`. The underlying `JdbcTemplate` uses `DataSourceUtils.getConnection()` to look up the resource for the same `DataSource`. It finds the thread-bound connection instead of obtaining an independent one.
5. **Service** sends the credit to **DB** the same way. The SQL statements are separate, but both travel over the same connection with auto-commit disabled. Releasing the connection after an individual JDBC operation does not return the transaction-bound connection to the pool.
6. If the target returns, **Proxy** asks **Manager** to commit. In the successful branch shown, **Manager** calls `Connection.commit()` and **DB** commits both updates. If the target throws a matching rollback exception, **Manager** calls `Connection.rollback()` and **DB** discards the changes. If the target throws a nonmatching exception, **Proxy** asks **Manager** to commit instead, and **Manager** calls `Connection.commit()`. In either commit branch, an existing rollback-only marker can force rollback rather than a physical commit.
7. **Manager** cleans up after the transaction ends. It unbinds the connection holder, restores connection state as needed, and releases the connection. With a pool, release normally returns the connection so another caller can use it.
8. **Proxy** returns to **Caller** only after completion. If the target threw and completion succeeded, the exception still escapes. If completion itself fails, that failure can reach the caller even though the target method returned normally.

The Java-side resource map is maintained by `TransactionSynchronizationManager`. For imperative transactions such as this one, it uses thread-local storage, keyed here by the `DataSource`. This is why several repository calls on the same thread can share one connection without passing it as an argument. It is also why work submitted to another thread does not automatically join the transaction. That applies to platform or virtual threads: a different thread means a different resource binding.

Spring coordinates the boundary, but PostgreSQL controls the database transaction. PostgreSQL acquires the write locks, decides whether updates can proceed, and makes committed changes visible according to isolation rules. With the normal PostgreSQL JDBC flow, switching off auto-commit prepares the connection for transactional work; the driver starts the database transaction when it sends the first transactional statement. A Spring transaction boundary and the moment PostgreSQL first does transactional work are not necessarily the same instant.

### See It Yourself

Add these loggers to `application.yml` for a local run. The transaction interceptor traces method boundaries; the JDBC transaction manager logs connection acquisition, commit or rollback, and release. `JdbcTemplate` shows the SQL operations, without needing to turn on parameter logging.

```yaml
logging:
  level:
    org.springframework.transaction.interceptor: TRACE
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

Inject `TransferService` into a test that is **not** itself transactional. Against the fresh fixture, first call `transfer(10, 99, 1_500)` and expect `TransferRejectedException`. Query the balances in a separate call after the exception:

```sql
SELECT id, balance_cents
FROM account
WHERE id IN (10, 20)
ORDER BY id;
```

You should still see 10,000 and 2,500 cents. Next call `transfer(10, 20, 1_500)` and run the query again. You should see 8,500 and 4,000 cents. For a debugger trace, break at `TransactionInterceptor.invoke()`, `DataSourceTransactionManager.doBegin()`, and `DataSourceUtils.doGetConnection()`. Follow the same thread from one breakpoint to the next and compare the connection held in the transaction resource with the one obtained for each update.

**Key points**
- Startup creates the proxy and transaction infrastructure; the call creates or joins the transaction.
- `TransactionInterceptor` applies the metadata, and the transaction manager owns transaction completion.
- `DataSourceUtils` lets multiple JDBC operations share one thread-bound connection.
- The target method returning is not the same event as the database committing.

## Keep the Boundary Visible and Short

A call from one method to another on the same target object is called **self-invocation**. It does not go back through the proxy. In the example below, a request routed through `importOne` enters a method with no transaction advice. Its call to `this.transfer` runs the annotated method body directly. Unless the caller already has a transaction, the ledger’s two JDBC updates can commit independently.

```java
package com.example.transfer;

import org.springframework.transaction.annotation.Transactional;

public class SelfInvokingTransferService {

    private final AccountLedger ledger;

    public SelfInvokingTransferService(AccountLedger ledger) {
        this.ledger = ledger;
    }

    public void importOne(long fromId, long toId, long cents)
            throws TransferRejectedException {
        this.transfer(fromId, toId, cents); // Bypasses the Spring transaction proxy.
    }

    @Transactional(rollbackFor = TransferRejectedException.class)
    public void transfer(long fromId, long toId, long cents)
            throws TransferRejectedException {
        ledger.post(fromId, toId, cents);
    }
}
```

Use the existing `TransferService` as the transaction boundary, and call it from a separate Spring bean. The class containing import coordination does not have to own the database transaction. This also keeps later import work, such as reading a file or recording progress, from being included in the transfer by accident.

```java
package com.example.transfer;

import org.springframework.stereotype.Component;

@Component
public class TransferImporter {

    private final TransferService transfers;

    public TransferImporter(TransferService transfers) {
        this.transfers = transfers;
    }

    public void importOne(long fromId, long toId, long cents)
            throws TransferRejectedException {
        transfers.transfer(fromId, toId, cents); // Calls the injected proxy.
    }
}
```

```mermaid
flowchart TD
    A["Import call"] --> B["Self-invoking service"]
    B --> C["Direct call to target method"]
    C --> D["No new transaction boundary"]
    A --> E["Transfer importer"]
    E --> F["Injected transfer proxy"]
    F --> G["Transaction boundary applied"]
```
1. **Import call** can enter **Self-invoking service**, where `importOne` calls `this.transfer`.
2. That **Direct call to target method** bypasses the interceptor, so there is **No new transaction boundary**. It can still participate in a transaction the caller already started, but the annotation on the inner method is not applied.
3. In the corrected design, **Import call** enters **Transfer importer**, which calls **Injected transfer proxy**.
4. The **Injected transfer proxy** gives Spring a point to intercept the call, so **Transaction boundary applied** means Spring can begin or join the transaction and apply the rollback rule.

Keep this boundary interceptable. A class-based proxy cannot override a final method, so that method silently runs without transaction advice. A final class that needs a class-based proxy causes proxy creation to fail at startup. The examples use a public, non-final method on a non-final class and inject the Spring-managed service rather than creating it with `new`.

Keep exceptions visible to the boundary too. If the transfer method catches `TransferRejectedException`, logs it, and returns normally after the debit, `rollbackFor` has no exception to match. Catch the exception **outside** the transfer call, as an importer or request handler would, when the goal is to report the rejection without changing the rollback decision.

The inverse can happen with nested service calls. Suppose an outer transaction calls an inner `REQUIRED` method through its proxy. The inner method fails and its interceptor marks the shared transaction **rollback-only**, which means it can no longer commit. If the outer method catches that failure and returns normally, Spring can throw `UnexpectedRollbackException` when the outer boundary tries to commit. Catching an exception does not clear a rollback-only marker. Decide where the operation should fail rather than teaching every caller to hide the failure.

Under load, an open JDBC transaction can hold a pool connection for its entire lifetime and hold write locks until completion. If the service makes an HTTP call after the debit, the HTTP wait extends both lifetimes. Other transfers targeting the same account can block, and those waiting transactions can occupy more connections. Eventually, even requests that touch unrelated accounts may be waiting for the pool.

Two transfers in opposite directions can also deadlock: one holds the write lock on account `10` and wants `20`, while the other holds `20` and wants `10`. PostgreSQL can abort one transaction to break the cycle. When contention warrants it, acquire the account locks in a consistent order across all writers; if retrying an aborted transaction, retry the whole unit in a fresh transaction, with a bounded policy. Do not retry an unknown commit outcome as though it were a known rollback.

**Key points**
- Call the transactional method through an injected Spring bean, not through `this` or a manually created instance.
- Let failures cross the boundary that owns the rollback decision.
- A caught inner failure can leave a shared transaction rollback-only.
- Keep slow external work outside a database transaction that holds connections or locks.

## What Declarative Transactions Are NOT

```mermaid
flowchart TD
    A["What the boundary can control"] --> B["Database work on its connection"]
    A --> C["External side effect"]
    A --> D["Work on another thread"]
    A --> E["Business invariant"]
    C --> F["Needs a delivery design"]
    D --> G["Needs its own boundary"]
    E --> H["Needs a rule and concurrency control"]
```
1. **What the boundary can control** includes **Database work on its connection**: the JDBC manager can commit or roll back the work that uses the participating connection.
2. An **External side effect**, such as a notification sent over HTTP, **Needs a delivery design** because the database cannot unsend the notification.
3. **Work on another thread** **Needs its own boundary** if it writes to the database, because the original connection is bound to the calling thread.
4. A **Business invariant**, such as “account balances cannot go negative,” **Needs a rule and concurrency control**. The transaction groups work; it does not infer which updates are legal.

### Not a Way to Undo an External Call

Imagine sending a transfer notification just after the debit and then failing to credit the destination. The database rolls back, but the notification has already left your process. Reversing the order gives you the opposite failure: the transfer commits, then the process stops before it sends the notification.

If the notification must survive a process crash, consider an **outbox**: a database table of messages waiting to be sent. Insert the outbox record in the same transaction as the balances, then let a separate worker deliver it after commit. That makes the balances and the intent to notify atomic. It does not make delivery happen exactly once; if the worker sends successfully and crashes before recording success, it may send again. Design the consumer to recognize duplicate messages.

### Not a Context That Follows Background Work

A task submitted to an executor, which runs work on another thread, does not get the caller’s thread-bound connection. A worker calling its own transactional service can start a valid transaction, but that transaction can commit even if the original transfer later rolls back. Parallelizing the debit and credit this way splits the exact boundary you wanted to preserve.

If both SQL statements must commit together, keep them in the same synchronous transaction. If work can happen independently after commit, give it its own boundary and decide how you will recover when it fails.

### Not a Substitute for Constraints, or a Portable Write Ban

`@Transactional` does not know which accounts may be debited, whether an amount is valid, or whether a request was already processed. The example checks the input, puts the available-funds check in the debit, and uses a database constraint as a final backstop. A real transfer needs additional rules, including authorization and duplicate-request handling.

The `readOnly = true` attribute describes the intended use of a transaction. Treat it as a hint whose effects depend on the manager, driver, and database, not as portable authorization. PostgreSQL rejects ordinary writes to permanent tables in a database transaction that is actually read-only. That is not the same as promising the annotation will enforce a write ban in every setup. If a client must not write, grant its database role only the permissions it needs.

**Key points**
- A JDBC rollback cannot undo an HTTP request or any other independent side effect.
- Imperative transactions do not follow work to another thread.
- Put business rules in explicit checks and database constraints; use permissions to enforce write access.

## Putting It All Together

Start with the failure that would leave the system in a state you cannot accept. Here, a successful debit paired with a failed credit is that failure. Put the boundary on `TransferService.transfer`, route callers through its proxy, and make both writes use the same `DataSource`. Then make the checked rejection a rollback condition. Each choice closes a different gap.

```mermaid
flowchart TD
    A["Fresh account fixture"] --> B["Call transfer to missing account"]
    B --> C["Check exception and unchanged balances"]
    C --> D["Call transfer to existing account"]
    D --> E["Check both committed balances"]
```
1. **Fresh account fixture** establishes 10,000 cents in account `10` and 2,500 cents in account `20`, with no account `99`.
2. **Call transfer to missing account** invokes `transfer(10, 99, 1_500)` through the Spring-managed proxy. The debit can succeed before the second update finds no destination.
3. **Check exception and unchanged balances** verifies both the API result and the database result. A test that checks only `TransferRejectedException` cannot tell the broken service from the corrected one.
4. **Call transfer to existing account** invokes `transfer(10, 20, 1_500)` through the same boundary.
5. **Check both committed balances** verifies that account `10` now holds 8,500 cents and account `20` holds 4,000 cents after the call. If the transfer is accidentally joining a test-managed transaction, those reads may see uncommitted writes, so do not wrap this check in a test-level transaction.

Here is the boundary test with JUnit Jupiter and Spring’s TestContext framework, which starts and injects a Spring application context for the test. Give it a fresh PostgreSQL database with the fixture and the datasource configuration from this lesson. Use a disposable database, not a shared one: the successful path commits real rows.

```java
package com.example.transfer;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

@SpringBootTest
class TransferServiceTest {

    private final TransferService transfers;
    private final JdbcClient jdbc;

    @Autowired
    TransferServiceTest(TransferService transfers, JdbcClient jdbc) {
        this.transfers = transfers;
        this.jdbc = jdbc;
    }

    @Test
    void rejectsWithoutDebitingThenCommitsAValidTransfer() throws Exception {
        assertThrows(TransferRejectedException.class,
                () -> transfers.transfer(10, 99, 1_500));

        assertEquals(10_000L, balanceOf(10)); // Verify rollback after the call exits.
        assertEquals(2_500L, balanceOf(20));

        transfers.transfer(10, 20, 1_500);

        assertEquals(8_500L, balanceOf(10));
        assertEquals(4_000L, balanceOf(20));
    }

    private long balanceOf(long accountId) {
        return jdbc.sql("SELECT balance_cents FROM account WHERE id = :id")
                .param("id", accountId)
                .query(Long.class)
                .single();
    }
}
```

In review, follow the call from the caller to the proxy, then from each write to its connection. Ask which failures actually escape the method and which of those failures trigger rollback. Finally, look for work that keeps the transaction open without needing to share its outcome. Those checks catch the mistakes that an annotation alone cannot prevent.

**Key points**
- Test a failure after the first write and inspect the database after the transactional call exits.
- Test the successful path too: both balances must change, not just the one you read first.
- Review the caller, connection, rollback rules, and time spent inside the boundary.
