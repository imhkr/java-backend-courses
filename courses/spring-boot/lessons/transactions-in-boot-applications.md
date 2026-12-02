# Transactions in Boot Applications

A transfer service moves $25 from account 101 to account 202. The first version calls one repository method to debit the sender and another to credit the recipient. On a quiet afternoon, every demo works.

Then a credit fails after the debit has already been committed. The customer sees an error and tries again. The first $25 is still missing from the sender’s balance, and the second attempt starts from that incorrect balance.

The fix is to put both writes inside one database transaction. Put the boundary—the point where the transaction begins and ends—around the transfer service method, not around each repository call. If either write fails and the transaction rolls back, neither balance change persists. Configure rollback for any checked exception that signals a failed transfer.

That fixes the partial write, but it leaves questions you’ll meet in production. What if the failure is a checked exception? What if the method calls another method on the same object? What if two requests try to spend the same balance?

**A database transaction groups operations into one unit of work whose changes become lasting together on commit or are discarded together on rollback.**

## Choose the Boundary Around the Business Operation

The business rule is simple: a transfer must subtract and add the same amount, and the sender must never go below zero. That rule spans two rows. A repository, which gives your application a way to read and write stored data, can update either row. It does not know whether both updates belong to the same transfer.

Put the boundary on a public method of a Spring-managed service. A Spring-managed object, or *bean*, is an object Spring creates and makes available for other beans to use. In the default proxy mode, Spring can give callers a *proxy*: an object that intercepts method calls before passing them to the service. The proxy is what gives `@Transactional` an effect.

```mermaid
flowchart LR
    Caller["Caller with no existing transaction"] --> Proxy["Service proxy begins transaction"]
    Proxy --> Debit["Debit account 101"]
    Debit -->|Succeeds| Credit["Credit account 202"]
    Debit -->|Failure matching rollback rules| Rollback["Roll back transaction"]
    Credit -->|Failure matching rollback rules| Rollback
    Credit -->|Succeeds| Commit["Attempt to commit both writes"]
```

1. `Caller with no existing transaction` asks the transfer service to move $25 through `Service proxy begins transaction`.
2. `Debit account 101` subtracts $25 inside the transaction. If the debit fails with an exception covered by the rollback rules, the credit is not attempted.
3. `Credit account 202` adds $25 inside the same transaction. In this example, both unchecked failures and the configured checked failure lead to `Roll back transaction`, which discards any changes already made.
4. After both writes succeed and the method returns normally, the proxy reaches `Attempt to commit both writes`. The changes become lasting only if the commit succeeds.

*Atomicity* is the all-or-nothing property illustrated here. It is not the same as *isolation*, which controls what one transaction can see of another transaction’s work and how concurrent operations interact. An atomic transfer can still use an unsafe balance check. You need to design both the boundary and the SQL.

By default, `@Transactional` uses `REQUIRED` propagation. *Propagation* is the rule for what an intercepted method does when a caller already has a transaction. With `REQUIRED`, the service starts one if necessary or joins the existing one. If it joins, returning from the service does not commit anything. The outer boundary still owns the final outcome.

Choose that outer boundary deliberately. A transfer should usually finish before you make a slow HTTP call or wait for a user to confirm something. Every extra operation inside the boundary increases the time the database may have to hold locks or reserve a connection. A lock is a database mechanism that makes conflicting operations wait or fail rather than modify the same data at the same time.

**Key points**
- Put the boundary around the operation whose writes must succeed together.
- `REQUIRED` joins an existing transaction instead of committing independently.
- Atomicity keeps writes together; isolation and SQL determine how concurrent requests interact.

## Implement a Transfer You Can Verify

Use a Spring Boot 4.2.0 project with Java 25 and the following dependencies in its Maven `pom.xml`. Spring Data JPA supplies repository interfaces, and Hibernate implements Jakarta Persistence, the API that maps Java objects to relational data. This example uses explicit update queries so you can see exactly when each balance changes.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-data-jpa</artifactId>
    </dependency>
    <dependency>
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <scope>runtime</scope>
    </dependency>
</dependencies>
```

Place your Boot application class in `com.example` or `com.example.transfers` so Boot discovers the types below. Use a disposable PostgreSQL database named `transfers` for the example. Apply this schema and seed data before starting the application; use a versioned migration rather than reapplying the seed in production.

```sql
CREATE TABLE account (
    id bigint PRIMARY KEY,
    balance numeric(19, 2) NOT NULL CHECK (balance >= 0)
);

INSERT INTO account (id, balance)
VALUES (101, 100.00), (202, 50.00);
```

Supply credentials through environment variables. Set Hibernate’s schema action to `validate` so a missing or incompatible table is reported at startup instead of being created for you.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/transfers
    username: ${DB_USER}
    password: ${DB_PASSWORD}
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
```

`Account` is an *entity*, a Java type whose instances represent rows. The Java code uses `BigDecimal` for exact decimal arithmetic. The transfer converts incoming amounts to two decimal places without rounding, matching the scale of the database column.

```java
package com.example.transfers;

import java.math.BigDecimal;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "account")
public class Account {

    @Id
    private Long id;

    @Column(nullable = false, precision = 19, scale = 2)
    private BigDecimal balance;

    protected Account() {
    }
}
```

Each update returns the number of rows it changed. Put the balance check in the debit itself, not in a preceding read. A separate read could tell two requests they can both afford the transfer even though only one can. The conditional update asks PostgreSQL to test and change the balance as one operation. The table constraint independently prevents a negative balance if another writer bypasses this repository.

```java
package com.example.transfers;

import java.math.BigDecimal;
import java.util.Optional;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface AccountRepository extends JpaRepository<Account, Long> {

    @Modifying
    @Query("""
            update Account account
            set account.balance = account.balance - :amount
            where account.id = :id and account.balance >= :amount
            """)
    int debitIfFunded(@Param("id") long id, @Param("amount") BigDecimal amount);

    @Modifying
    @Query("""
            update Account account
            set account.balance = account.balance + :amount
            where account.id = :id
            """)
    int credit(@Param("id") long id, @Param("amount") BigDecimal amount);

    @Query("select account.balance from Account account where account.id = :id")
    Optional<BigDecimal> findBalance(@Param("id") long id);
}
```

The declared update methods rely on the service transaction; `@Modifying` tells Spring Data JPA to execute an update. It does not start a transaction. Adding separate transaction boundaries to those methods so they can run without a transactional service would bring back the partial-write problem.

A checked exception is one Java requires you to catch or declare. Here, `RecipientNotFoundException` is checked because it extends `Exception`, not `RuntimeException`.

```java
package com.example.transfers;

public class RecipientNotFoundException extends Exception {

    public RecipientNotFoundException(long recipientId) {
        super("Recipient account does not exist: " + recipientId);
    }
}
```

The wrong rule is plain `@Transactional` on this method: under Spring’s default policy, a checked exception leaving the method does **not** trigger rollback. If the debit succeeded but the recipient did not exist, Spring could commit the debit and still return the exception to the caller. The correct rule names the checked exception in `rollbackFor`.

```java
package com.example.transfers;

import java.math.BigDecimal;
import java.math.RoundingMode;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class TransferService {

    private final AccountRepository accounts;

    public TransferService(AccountRepository accounts) {
        this.accounts = accounts;
    }

    @Transactional(rollbackFor = RecipientNotFoundException.class) // Plain @Transactional would commit on this checked exception by default.
    public void transfer(long senderId, long recipientId, BigDecimal amount)
            throws RecipientNotFoundException {
        BigDecimal cents = amount.setScale(2, RoundingMode.UNNECESSARY);
        if (senderId == recipientId || cents.signum() <= 0) {
            throw new IllegalArgumentException("Use distinct accounts and a positive amount");
        }
        if (accounts.debitIfFunded(senderId, cents) != 1) {
            throw new IllegalStateException("Sender is missing or has insufficient funds");
        }
        if (accounts.credit(recipientId, cents) != 1) {
            throw new RecipientNotFoundException(recipientId);
        }
    }
}
```

```mermaid
flowchart TD
    Start["Service proxy starts a new transaction"] --> Validate["Validate transfer"]
    Validate -->|Valid| Check{"Debit changed one row?"}
    Validate -->|Unchecked exception| Undo["Roll back transaction"]
    Check -->|No| Rejected["Throw unchecked exception"]
    Check -->|Update throws| Undo
    Check -->|Yes| Recipient{"Credit changed one row?"}
    Recipient -->|No| Missing["Throw checked exception"]
    Recipient -->|Update throws| Undo
    Recipient -->|Yes| Done["Return normally"]
    Rejected --> Undo
    Missing --> Undo
    Done --> Save["Attempt commit"]
```

1. With no existing transaction, the service proxy starts one. The service validates the amount and account IDs before running either update. A validation exception or an unchecked exception from either update triggers rollback.
2. `Debit changed one row?` checks the debit count. If there is no eligible sender row, `Throw unchecked exception` leads to `Roll back transaction`.
3. `Credit changed one row?` checks the credit count. If the recipient is missing, `Throw checked exception` leads to `Roll back transaction` because `rollbackFor` matches it.
4. If both updates change one row, `Return normally` hands control back to the proxy. The proxy attempts the commit; the caller sees success only if it completes.

From the seeded state, a successful transfer from 101 to 202 changes the balances to `75.00` and `75.00`. Try another $25 transfer from 101 to a nonexistent recipient, such as 999. After the caller receives `RecipientNotFoundException`, the balances should still be `75.00` and `75.00`. With plain `@Transactional` and the default rollback policy, the second attempt would instead leave `50.00` and `75.00`. Query after the service call, using a separate database session, to observe what actually committed.

```sql
SELECT id, balance
FROM account
WHERE id IN (101, 202)
ORDER BY id;
```

Under the default policy, `RuntimeException` and `Error` cause rollback; checked exceptions do not unless a rule says otherwise. Spring also supports a global policy through `@EnableTransactionManagement(rollbackOn = RollbackOn.ALL_EXCEPTIONS)`, available since Spring Framework 6.2. This changes the default for annotation-driven transactions using that Spring configuration, not just this transfer. A matching explicit rollback or no-rollback rule still takes precedence; the setting does not change programmatic transaction boundaries.

**Key points**
- `@Modifying` chooses update execution; the service supplies the transaction.
- Use `rollbackFor` when a checked exception means the work must not commit.
- A conditional update protects the balance against concurrent debits without a separate precheck.

## Under the Hood

Start at the line a caller writes: `transferService.transfer(101L, 202L, new BigDecimal("25.00"))`. The Java compiler does not insert a database begin or commit around that line. Spring builds the interception machinery at startup, then supplies a transaction for each call that needs one.

In the single-database JPA setup shown here, Boot configures an `EntityManagerFactory` and, unless you supply your own transaction manager, a `JpaTransactionManager`. An `EntityManagerFactory` creates `EntityManager` instances. An `EntityManager` supplies a *persistence context*: a working set that tracks managed entity instances and their changes. The factory is application infrastructure; the working set for the transfer is scoped to its transaction.

At startup, Spring’s transaction infrastructure registers a `BeanFactoryTransactionAttributeSourceAdvisor`. An *advisor* pairs a rule for selecting methods with code to run when those methods are called. Here, `AnnotationTransactionAttributeSource` supplies attributes such as propagation and rollback rules, and `TransactionInterceptor` runs the transaction logic. Spring wraps eligible beans as they are created. The proxy and transaction infrastructure exist before the first request; the transfer’s `EntityManager` and database transaction do not.

```mermaid
sequenceDiagram
    participant C as Caller
    participant P as Proxy
    participant M as Tx manager
    participant S as Service
    participant D as Postgres
    C->>P: Call transfer
    Note over P,M: No existing transaction
    P->>M: Get transaction
    Note over M: Begin JPA transaction and bind resources
    alt Begin succeeds
        M-->>P: Return new transaction status
        P->>S: Run transfer
        opt Validation succeeds
            S->>D: Execute conditional debit via repository and Hibernate
            opt Debit updates one row
                S->>D: Execute credit via repository and Hibernate
            end
        end
        S-->>P: Return normally or throw
        alt Exception matches rollback rules
            P->>M: Request rollback
            M->>D: Roll back via JPA and JDBC if a database transaction is active
        else Normal return or exception without a rollback rule
            P->>M: Request commit
            Note over M,D: If not rollback-only, Hibernate may flush before JDBC commit
        end
        M-->>P: Return or throw after completion and cleanup
        P-->>C: Return normally or propagate failure
    else Begin fails
        M-->>P: Throw transaction creation failure
        P-->>C: Propagate failure without invoking service
    end
```

1. `Caller` invokes `Proxy`. `TransactionInterceptor.invoke` delegates to `TransactionAspectSupport.invokeWithinTransaction`, which resolves the method’s attributes and chooses the transaction manager. The call is intercepted on the caller’s thread; Spring does not start a worker thread for it.
2. `Proxy` asks `Tx manager` for a transaction. `AbstractPlatformTransactionManager.getTransaction` applies propagation. With no existing transaction, `JpaTransactionManager.doBegin` creates or obtains an `EntityManager` and begins the JPA transaction. Hibernate coordinates the JDBC work; connection acquisition and the first server-side transaction activity depend on connection handling and when SQL is sent. If beginning the transaction fails, the service does not run.
3. `Tx manager` returns a transaction status to `Proxy`. The status records whether this call opened a transaction. `TransactionSynchronizationManager` keeps resources in a thread-local map keyed by their factories. The manager binds an `EntityManagerHolder` under the `EntityManagerFactory` key, allowing repositories on the same thread to reuse its `EntityManager`.
4. `Proxy` calls `Service`. After validation, the repository uses the transaction-bound `EntityManager` to execute the debit. It executes the credit only if the debit updates one row. These bulk queries execute as SQL and return row counts; they are not queued Java entity mutations.
5. If an exception matches a rollback rule, `Proxy` requests rollback. The manager rolls back the JPA transaction, discarding any database changes made in it.
6. On normal return or an exception without a matching rollback rule, `Proxy` requests commit. The manager checks whether the transaction is rollback-only before committing. Hibernate may flush pending entity changes as part of commit; flushing is not committing, and the example’s bulk updates have already executed. If commit succeeds after an unmatched checked exception, Spring still propagates that exception. A flush or commit failure can also reach the caller after the service body returns normally.
7. After completing the transaction it owns, `Tx manager` unbinds the resources it bound for the transaction and closes the `EntityManager` it opened. Connection release follows the provider’s cleanup rules. The proxy then returns normally or propagates a failure.

If `getTransaction` finds an existing transaction, `REQUIRED` does not start another one. A participating method can mark the shared transaction *rollback-only*: it cannot commit, even if an outer caller catches the original exception. If that outer boundary later tries to commit, Spring can raise `UnexpectedRollbackException`. Catching a failure changes Java control flow; it does not clear the marker on the database work.

JPQL, the query language used in the repository annotations, exposes another important difference between memory and SQL. Bulk updates change rows without updating managed entity instances already loaded into the persistence context. If you load an `Account`, run one of these update queries, and then inspect the same Java object, it may still hold the old balance. This lesson’s write path avoids that by not loading the entities. If you mix the two approaches, plan when to flush pending changes and when to refresh or clear stale state. Clearing detaches entities and can discard unflushed changes, so do not do it blindly.

### See It Yourself

Add these logging levels to `application.yml` in a local environment. Transaction tracing identifies the intercepted method; the JPA manager logs transaction decisions; Hibernate logs the SQL. Keep verbose logging out of a busy production deployment unless you have a specific diagnostic window.

```yaml
logging:
  level:
    org.springframework.transaction.interceptor: TRACE
    org.springframework.orm.jpa.JpaTransactionManager: DEBUG
    org.hibernate.SQL: DEBUG
```

Run the successful transfer and then the missing-recipient transfer. Look for the debit and credit SQL in both attempts. For the second attempt, an executed debit is not evidence that it committed. Confirm the rollback in the transaction log and the final balances in a separate session. To inspect call order directly, put breakpoints on `TransactionInterceptor.invoke`, `JpaTransactionManager.doBegin`, and `JpaTransactionManager.doRollback`.

**Key points**
- Spring creates proxies when it creates eligible beans; intercepted calls open or reuse transaction resources at runtime.
- Repository work reuses the transaction’s `EntityManager` on the same thread.
- Executing SQL or flushing changes does not commit them.
- A participating call can leave the outer transaction rollback-only.

## Keep Reads and Writes Predictable Under Load

A read can benefit from a transaction even when it never writes. A balance screen might need to fetch several values as one unit of work. A service that navigates a lazy association—related data Hibernate loads only when requested—can do so before its persistence context closes. In either case, a service method defines where the data access happens and when the resources can be released.

Mark a read-only service boundary with `readOnly = true`. This is an intent and optimization hint, not an authorization rule. For a new read-only transaction in the usual Spring and Hibernate setup, Spring’s JPA integration can set Hibernate’s flush mode to avoid automatic flushing and mark loaded entities read-only to reduce change tracking. The scalar queries below return only balances, not managed entities, so the entity-tracking savings do not apply to them. The explicit boundary still groups both reads and makes their intent clear.

```java
package com.example.transfers;

import java.math.BigDecimal;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class BalanceService {

    private final AccountRepository accounts;

    public BalanceService(AccountRepository accounts) {
        this.accounts = accounts;
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public BalancePair balances(long firstId, long secondId) {
        BigDecimal first = accounts.findBalance(firstId).orElseThrow();
        BigDecimal second = accounts.findBalance(secondId).orElseThrow();
        return new BalancePair(first, second);
    }

    public record BalancePair(BigDecimal first, BigDecimal second) {
    }
}
```

*Isolation level* sets the visibility rules between concurrent transactions. At PostgreSQL’s default `READ COMMITTED` level, each statement takes its own *snapshot*, its view of the committed data. Two reads can therefore straddle a transfer commit. At PostgreSQL’s `REPEATABLE READ` level, both reads use the snapshot established by the first relevant statement. That is why the example requests `REPEATABLE_READ` as well as `readOnly = true`. Those attributes apply when the method starts a new transaction. Joining an existing `REQUIRED` transaction does not replace its isolation level or turn it read-only.

```mermaid
sequenceDiagram
    participant R as Reader
    participant W as Writer
    participant D as Postgres
    R->>D: Read account 101
    D-->>R: Balance is 100
    W->>D: Commit transfer
    R->>D: Read account 202
    alt Read committed
        D-->>R: Balance is 75
    else Repeatable read
        D-->>R: Balance is 50
    end
```

1. `Reader` reads account 101 from `Postgres` before the transfer commits. Both isolation levels return `100`.
2. `Writer` commits the $25 transfer. `Postgres` now has committed balances of `75` and `75` for transactions that see the new state.
3. `Reader` then reads account 202. In `Read committed`, the second statement sees the new snapshot and returns `75`. The pair `100`, `75` never existed as one committed state.
4. In `Repeatable read`, the second statement uses the earlier snapshot and returns `50`. The pair `100`, `50` describes the same committed state, even though it is no longer the latest one.

If both values fit naturally in one SQL query, prefer that: one statement at `READ COMMITTED` already uses one snapshot. Don’t pay for a longer-lived snapshot just because a method reads. Long transactions can keep old row versions available and delay their cleanup. Also, whether `readOnly` reaches the JDBC connection depends on the transaction manager, provider, and driver configuration. If PostgreSQL receives a read-only transaction, it rejects ordinary writes to permanent tables. Do not rely on the hint to replace database privileges.

Writes have their own timing problems. At `READ COMMITTED`, if two requests debit the same account, PostgreSQL can make one wait for the other’s row lock, then reevaluate the debit condition against the updated row. The second request may legitimately update zero rows. That is a business rejection, not a reason to retry.

Opposite-direction transfers introduce a different failure: one transaction locks 101 and waits for 202 while another locks 202 and waits for 101. This is a *deadlock*, a cycle of transactions waiting on one another. PostgreSQL detects the cycle and aborts one transaction. If this path is hot, acquire the account locks in a consistent order before modifying balances. For example, use the following statement inside the transaction with `$1` and `$2` bound to the account IDs, and use the same ordering in every code path that locks the two rows.

```sql
SELECT id
FROM account
WHERE id IN ($1, $2)
ORDER BY id
FOR UPDATE;
```

Retry a transient database conflict only from outside the failed transaction, so the next attempt starts with a fresh transaction. Bound the attempts and wait briefly between them; retrying immediately under contention can compound it. Do not retry an ambiguous commit by blindly submitting the transfer again. If callers may repeat a request after a timeout, use an *idempotency key*: a stable transfer identifier backed by a database uniqueness constraint and recorded with the balance changes.

**Key points**
- Read-only transactions can reduce ORM work, but `readOnly` does not select an isolation level.
- Prefer one query when it can supply the consistent view you need.
- Order locks consistently and retry transient failures only in fresh transactions.

## What a Spring Transaction Is NOT

### Not an Annotation That Intercepts Every Call

In proxy mode, a method calling another method on the same object is *self-invocation*. The second call goes straight to the target object, not through the proxy. In the wrong version below, a caller enters `move`, which is not transactional. `this.write` bypasses the interceptor on `write`. With no ambient transaction, the modifying query lacks the transaction it needs; with one, it can run inside that transaction, but the annotation on `write` still has no effect.

```java
package com.example.transfers;

import java.math.BigDecimal;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class SelfInvokingTransfer {

    private final AccountRepository accounts;

    public SelfInvokingTransfer(AccountRepository accounts) {
        this.accounts = accounts;
    }

    public void move(long senderId, long recipientId, BigDecimal amount)
            throws RecipientNotFoundException {
        this.write(senderId, recipientId, amount); // Wrong: the call never crosses the proxy.
    }

    @Transactional(rollbackFor = RecipientNotFoundException.class)
    public void write(long senderId, long recipientId, BigDecimal amount)
            throws RecipientNotFoundException {
        if (accounts.debitIfFunded(senderId, amount) != 1) {
            throw new IllegalStateException("Debit rejected");
        }
        if (accounts.credit(recipientId, amount) != 1) {
            throw new RecipientNotFoundException(recipientId);
        }
    }
}
```

The simplest fix is the `TransferService` above: make the externally called method the transaction boundary. If a separate bean legitimately owns orchestration, inject the service and cross the proxy through that reference.

```java
package com.example.transfers;

import java.math.BigDecimal;
import org.springframework.stereotype.Service;

@Service
public class TransferCoordinator {

    private final TransferService transfers;

    public TransferCoordinator(TransferService transfers) {
        this.transfers = transfers;
    }

    public void move(long senderId, long recipientId, BigDecimal amount)
            throws RecipientNotFoundException {
        transfers.transfer(senderId, recipientId, amount); // Right: calls the injected service proxy.
    }
}
```

```mermaid
flowchart LR
    Caller["Caller"] --> Same["SelfInvokingTransfer"]
    Same -->|Direct call| Write["Write with no new boundary"]
    Caller --> Coordinator["TransferCoordinator"]
    Coordinator -->|Injected reference| Proxy["TransferService proxy"]
    Proxy --> Transfer["Transactional transfer"]
```

1. In the wrong path, `Caller` enters `SelfInvokingTransfer` through its unannotated entry point. The `Direct call` reaches `Write with no new boundary` without interception.
2. In the corrected path, `Caller` enters `TransferCoordinator`. Its `Injected reference` points to `TransferService proxy`, not to a manually constructed service.
3. `TransferService proxy` applies the transaction rules before calling `Transactional transfer`, so both writes participate in the intended boundary.

For class-based proxies, Spring creates a subclass. A `final` method cannot be overridden, so it is silently not advised. A `final` class cannot be subclassed, so startup fails if Spring needs to create a class-based proxy for it. Use public, non-final transaction entry points, and obtain the service from Spring instead of constructing it with `new`.

### Not a Way to Undo Work Outside PostgreSQL

If you call an HTTP payment API after the debit and then the local credit fails, PostgreSQL cannot undo the HTTP request. The same applies to an email already sent or a message already accepted by a broker. Waiting for a network response inside the database transaction also holds local resources longer without making the remote effect reversible.

If the remote work must follow a committed transfer, consider a *transactional outbox*: a table where you insert a record describing the work in the same transaction as the balance changes. A separate process reads committed records and delivers them. A crash after delivery but before recording success can cause a duplicate delivery. Downstream handling still needs to recognize repeats.

### Not a Guarantee of an Independent Commit

A nested Java call is not necessarily a nested database transaction. With `REQUIRED`, an intercepted inner call shares the caller’s transaction. Use that for the debit and credit: if either fails, both must be undone.

`REQUIRES_NEW` is a different propagation rule. It suspends the outer transaction and starts an independent one. If the inner transaction commits and the outer transaction rolls back, the inner change remains. That can fit an audit record meant to survive a failed operation. It does not fit the credit in a transfer. It can also need a second database connection while the suspended outer transaction holds its own. Under load, requests can exhaust the pool waiting for those extra connections. If the inner work needs a lock held by the suspended outer transaction, it can wait on work that the caller cannot resume until the inner call returns.

**Key points**
- An annotation on a self-invoked method does not create a proxy boundary.
- A local database rollback cannot undo an external side effect.
- `REQUIRES_NEW` changes commit independence and resource usage, not just call structure.

## Putting It All Together

Start with the invariant: one successful transfer must subtract and add the same amount without allowing a negative sender balance. Give it one public service boundary. Use SQL to enforce the conditions that are sensitive to concurrency, and name the checked failures that must roll back. Decide what belongs outside the transaction before adding integrations.

Then verify what survives the method call. The following manual exercise invokes the real service bean from a caller with no surrounding transaction. It resets the two balances in a disposable database and tests both outcomes. `JdbcTemplate` runs JDBC operations and is available in this setup. `TransferVerification` is a plain class; to run it, register a temporary `ApplicationRunner` bean in your Boot application class: `@Bean ApplicationRunner verifyTransfers(TransferService transfers, JdbcTemplate jdbc) { return args -> new TransferVerification(transfers, jdbc).verify(); }`. Import `org.springframework.boot.ApplicationRunner`, `org.springframework.context.annotation.Bean`, `org.springframework.jdbc.core.JdbcTemplate`, and the transfer classes if they are in a different package. Use the runner only with the disposable database: it resets balances on every startup. The checks query the database after each service invocation completes rather than inspecting cached entities.

```java
package com.example.transfers;

import java.math.BigDecimal;
import org.springframework.jdbc.core.JdbcTemplate;

public class TransferVerification {

    private final TransferService transfers;
    private final JdbcTemplate jdbc;

    public TransferVerification(TransferService transfers, JdbcTemplate jdbc) {
        this.transfers = transfers;
        this.jdbc = jdbc;
    }

    public void verify() throws RecipientNotFoundException {
        jdbc.update("update account set balance = 100.00 where id = 101");
        jdbc.update("update account set balance = 50.00 where id = 202");

        transfers.transfer(101L, 202L, new BigDecimal("25.00"));
        expectBalance(101L, "75.00");
        expectBalance(202L, "75.00");

        try {
            transfers.transfer(101L, 999L, new BigDecimal("25.00"));
            throw new AssertionError("Expected the recipient lookup to fail");
        } catch (RecipientNotFoundException expected) {
            expectBalance(101L, "75.00");
            expectBalance(202L, "75.00");
        }
    }

    private void expectBalance(long accountId, String expected) {
        BigDecimal actual = jdbc.queryForObject(
                "select balance from account where id = ?", BigDecimal.class, accountId);
        if (actual == null || actual.compareTo(new BigDecimal(expected)) != 0) {
            throw new AssertionError("Unexpected balance for " + accountId + ": " + actual);
        }
    }
}
```

```mermaid
flowchart TD
    Seed["Seed balances"] --> Good["Run successful transfer"]
    Good --> CommitCheck["Read committed balances"]
    CommitCheck --> Bad["Run missing-recipient transfer"]
    Bad --> RollbackCheck["Read unchanged balances"]
```

1. `Seed balances` sets account 101 to `100.00` and account 202 to `50.00` in the disposable database. Account 999 must not exist.
2. `Run successful transfer` moves `25.00` through the injected Spring service. `Read committed balances` checks for `75.00` in both accounts after the service owns and completes its transaction.
3. `Run missing-recipient transfer` executes a debit, finds no recipient row to credit, and throws a checked exception. `Read unchanged balances` verifies that both balances are still `75.00`, proving that the debit did not survive.

When you turn this exercise into an integration test, keep the caller non-transactional for these assertions. A test that opens its own transaction can make `REQUIRED` join it. The test may then see the writes that it made, and its cleanup may roll them back, without ever verifying what a production caller sees after a real commit. Test concurrent transfers separately, using independent transactions, to check the balance rule and observe lock behavior.

**Key points**
- Verify success and failure from outside the transaction that performs the writes.
- Test concurrent requests separately from single-request rollback.
- Keep the transaction as short as the business invariant allows.
