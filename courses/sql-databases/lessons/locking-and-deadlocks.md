# Locking and Deadlocks

A Java payment service receives two transfers at the same time. One moves $10 from account 101 to account 202; the other moves $7 in the opposite direction. Each request starts a transaction, a group of database operations that either commits together or rolls back together.

The service updates the sender first. The first transaction changes account 101; the second changes account 202. Each change is still uncommitted, so PostgreSQL makes any other transaction that wants to update that same row wait.

Now each transaction tries to credit its recipient. The first needs account 202, and the second needs account 101. Neither can finish while the other still holds its row. PostgreSQL detects the cycle and aborts one transaction. The database stays consistent, but one customer’s request fails.

The fix is to separate business order from lock order. The sender still pays and the recipient still receives, but every transfer reserves account 101 before account 202. The two requests may still wait for each other. They no longer wait in a circle.

**Database locking coordinates concurrent access by making incompatible operations wait or fail, and a deadlock is a cycle in which each transaction waits for another transaction in the cycle.**

## The Problem: Two Rows, Two Orders

A lock is a claim that PostgreSQL checks when another operation wants to access the same resource. Two claims are *compatible* when both can be held at once. Two transactions cannot both update the same row before either finishes, but an ordinary `SELECT` can still read a committed version of that row. A row lock is not a ban on reading.

An `UPDATE` takes the row lock it needs even if you never write an explicit locking query. That makes sender-first code deceptively simple: every statement is valid in isolation, but the application chooses a different lock order when the direction of the transfer changes.

### Reproduce the Failure in Two Sessions

Use a disposable PostgreSQL database. The Java service in this lesson stores money in cents as `bigint`, a whole-number type. The nonnegative constraint rejects any write that would leave a balance below zero.

```sql
CREATE TABLE accounts (
    id bigint PRIMARY KEY,
    balance_cents bigint NOT NULL CHECK (balance_cents >= 0)
);

INSERT INTO accounts (id, balance_cents)
VALUES (101, 10000), (202, 10000);
```

Open two `psql` sessions connected to that database. Run the first update in session A, then the first update in session B. Submit A’s second update and, while it waits, submit B’s second update. Do not commit either transaction between those steps.

```sql
-- Session A: run these two statements first.
BEGIN;
UPDATE accounts SET balance_cents = balance_cents - 1000 WHERE id = 101;

-- Session B: run these two statements next.
BEGIN;
UPDATE accounts SET balance_cents = balance_cents - 700 WHERE id = 202;

-- Session A: waits for B to release account 202.
UPDATE accounts SET balance_cents = balance_cents + 1000 WHERE id = 202;

-- Session B: requests account 101 and closes the cycle.
UPDATE accounts SET balance_cents = balance_cents + 700 WHERE id = 101;
```

```mermaid
flowchart LR
    A["Session A holds 101"] -->|"waits for 202"| B["Session B holds 202"]
    B -->|"waits for 101"| A
```
1. The two debits leave **Session A holds 101** and **Session B holds 202**. Neither session has committed, so both locks remain held.
2. Session A tries to credit account 202. The **waits for 202** arrow points to Session B, which holds that lock.
3. Session B tries to credit account 101. The **waits for 101** arrow points back to Session A, closing the cycle: neither session can finish while the other holds its lock.

One session receives SQLSTATE `40P01`, PostgreSQL’s five-character error code for a detected deadlock. Do not assume which session receives it. The other update can then complete. Issue `ROLLBACK` in both sessions to reset the exercise. In the failed session it clears the aborted transaction block; in the surviving session it discards the transfer that could otherwise commit.

The timing matters. If A commits before B tries to update account 202, the same statements succeed. A passing test with one request at a time tells you whether the arithmetic works, not whether the lock order works.

**Key points**
- An `UPDATE` takes a row lock without an explicit `FOR UPDATE`.
- A wait becomes a deadlock only when the wait dependencies form a cycle.
- PostgreSQL aborts one transaction to break the cycle; the application must handle that failure.

## Put Lock Order in the Code

A *lock order* is the order in which a transaction requests locks on multiple resources. For transfers between existing accounts, use ascending account ID. Every transfer path must follow it, regardless of direction. Once a transfer holds both locks, it can debit and credit in business order because it no longer needs to acquire either account lock.

*Pessimistic locking* means asking for a lock before making a decision that depends on the data. Here `SELECT ... FOR UPDATE` locks one account row and returns its balance. Use two single-row queries to make the order explicit. This costs two database round trips before the updates, but it makes the sequence visible in code and gives you a balance you can safely use for the debit decision.

```mermaid
flowchart TD
    T["Transfer 202 to 101"] --> L["Lock 101"]
    L --> H["Lock 202"]
    H --> C["Check balance of 202"]
    C -->|"enough funds"| W["Debit 202, credit 101"]
    C -->|"insufficient funds"| R["Roll back"]
    W --> K["Commit"]
```
1. **Transfer 202 to 101** identifies account 202 as the sender and account 101 as the recipient.
2. **Lock 101** claims the lower ID first, even though it is the recipient. A competing transfer that already holds 101 makes this request wait here.
3. **Lock 202** claims the higher ID next. Once both locks are held, other transactions cannot update either row until this transaction finishes.
4. **Check balance of 202** uses the sender’s locked balance, not the balance of whichever row was locked first.
5. If there are enough funds, **Debit 202, credit 101** performs the two writes. **Commit** makes the transfer durable and releases both locks.
6. If funds are insufficient, **Roll back** ends the transaction and releases the locks without changing either balance.

The following Spring Boot example uses `JdbcTemplate`, Spring’s JDBC helper, with `spring-boot-starter-jdbc` and the PostgreSQL JDBC driver. JDBC is Java’s standard database API. Assume one PostgreSQL data source and Boot’s JDBC transaction manager. Call the service through its Spring-managed bean so that `@Transactional` starts or joins a transaction before the method runs. If this call starts the transaction, Spring applies its commit and rollback rules when the method exits. If it joins an existing transaction, the outer transaction boundary controls when that transaction ends.

```java
package com.example.accounts;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderedTransferService {
    private final JdbcTemplate jdbc;

    public OrderedTransferService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public void transfer(long senderId, long recipientId, long cents) {
        if (senderId == recipientId || cents <= 0) {
            throw new IllegalArgumentException("Use distinct accounts and a positive amount");
        }

        long lowerId = Math.min(senderId, recipientId);
        long higherId = Math.max(senderId, recipientId);
        long lowerBalance = lockBalance(lowerId); // Lock by ID, not by transfer direction.
        long higherBalance = lockBalance(higherId);

        long senderBalance = senderId == lowerId ? lowerBalance : higherBalance;
        if (senderBalance < cents) {
            throw new IllegalStateException("Insufficient funds");
        }

        jdbc.update("""
                UPDATE accounts SET balance_cents = balance_cents - ? WHERE id = ?
                """, cents, senderId);
        jdbc.update("""
                UPDATE accounts SET balance_cents = balance_cents + ? WHERE id = ?
                """, cents, recipientId);
    }

    private long lockBalance(long accountId) {
        Long balance = jdbc.queryForObject("""
                SELECT balance_cents FROM accounts WHERE id = ? FOR UPDATE
                """, Long.class, accountId);
        if (balance == null) {
            throw new IllegalStateException("Unexpected null account balance");
        }
        return balance;
    }
}
```

A missing account is not a row you can lock. Here `queryForObject` throws `EmptyResultDataAccessException` if it finds no row. That runtime exception makes Spring roll back, including any first lock already taken. Insufficient funds also produces a runtime exception. A failure on the credit, such as a balance overflowing `bigint`, rolls back the debit as well.

Why does ordering remove this cycle? While a transfer waits for its second account, it holds only a lower ID. A cycle would require the IDs to keep increasing along the waits and eventually return to the starting ID. That cannot happen. This argument covers the two account rows and this acquisition rule, not every lock in the database. A job that locks accounts in reverse order, or a new write path that also locks another table in a different order, invalidates the argument.

`FOR UPDATE` is deliberately strong here. It conflicts with other row-locking commands, including `FOR KEY SHARE`, which can be used to protect a referenced key. If a transaction only changes non-key columns, PostgreSQL’s `FOR NO KEY UPDATE` is a weaker option: it still conflicts with another balance update but allows `FOR KEY SHARE`. Choose a weaker mode only when it covers every write the transaction can make. For a single-account debit, a conditional `UPDATE` that checks the balance in the `WHERE` clause may be enough; taking a separate read lock would add a round trip without improving that operation.

**Key points**
- Acquire account locks by ascending ID on every transfer path.
- Take both locks before using a balance to decide whether to write.
- Keep the locking reads and writes in one transaction on one connection.

## Under the Hood

Start with `lockBalance(higherId)` on a busy account. Two layers are involved: Spring arranges a database transaction on a JDBC connection, and PostgreSQL decides whether the statement can lock the row. The Java thread waits for a database response; it does not run PostgreSQL’s lock scheduler.

```mermaid
sequenceDiagram
    participant Proxy as Spring proxy and transaction advice
    participant Manager as JDBC transaction manager
    participant Service as Transfer service
    participant Template as JdbcTemplate
    participant Driver as PostgreSQL JDBC driver
    participant Backend as PG backend
    participant Locks as Lock manager
    Proxy->>Manager: Start a new JDBC transaction
    Manager->>Manager: Obtain connection, disable auto-commit if needed, and bind it
    Manager-->>Proxy: JDBC transaction ready
    Proxy->>Service: Invoke transfer
    Note over Service,Backend: The lower-account locking read runs first and is omitted here.
    Service->>Template: Query and lock higher account
    Template->>Driver: Execute locking query on bound connection
    Driver->>Backend: SELECT ... FOR UPDATE with higher account ID
    Backend->>Locks: Wait on holder's transaction ID
    Locks-->>Backend: Wake waiter after conflicting lock is released
    Backend->>Backend: Recheck row and acquire lock
    Backend-->>Driver: Return locked row
    Driver-->>Template: Supply query result
    Template-->>Service: Return mapped balance
    Note over Service,Backend: The service checks funds and executes both updates on the same connection.
    Service-->>Proxy: Return normally
    Proxy->>Manager: Commit transaction
    Manager->>Driver: Connection.commit()
    Driver->>Backend: COMMIT
    Backend->>Locks: Release transaction locks and wake eligible waiters
```
1. The **Spring proxy** intercepts the external call. Its transaction advice asks the **JDBC transaction manager** to start a transaction; this walkthrough assumes no existing transaction.
2. The manager obtains the connection, disables auto-commit if needed, and binds the connection to the thread before the advice invokes the **Transfer service**. Disabling auto-commit does not itself send `BEGIN`; the driver starts the PostgreSQL transaction when it executes the first SQL that needs it.
3. The service locks the lower account first, then asks **JdbcTemplate** to lock the higher account. `JdbcTemplate` uses the bound connection, and the **PostgreSQL JDBC driver** sends the locking query to the **PG backend**.
4. The backend finds the row and detects a conflicting lock. In the wait shown here, it waits on the holder’s transaction ID through the **Lock manager**.
5. When the conflicting lock is released, the lock manager wakes the backend. Waking is not a grant: the backend must recheck the row and acquire the lock before returning it.
6. The backend returns the locked row through the driver, and `JdbcTemplate` maps its balance to a Java value.
7. `JdbcTemplate` returns the balance to the **Transfer service**, which checks funds and issues both updates on the same connection.
8. After the service returns normally, the transaction advice asks the manager to commit. The manager calls `Connection.commit()`, and the driver sends `COMMIT`.
9. PostgreSQL releases the transaction’s locks and wakes eligible waiters. Those waiters must still check whether they can proceed.

### From Annotation to Connection

At startup, Spring enables transaction advice and creates a proxy for the service bean. *Advice* is code that runs around a method call. `TransactionInterceptor` provides that advice for `@Transactional`. Startup builds the interception path; it does not open a database transaction for each annotated method.

At request time, `TransactionInterceptor` obtains the applicable transaction settings and invokes the transaction manager. With Boot’s `JdbcTransactionManager`, a new JDBC transaction obtains a connection from the configured `DataSource`, switches off auto-commit if needed, and binds the connection holder to the current thread. `DataSourceUtils` supplies that same connection to `JdbcTemplate` for each query and update.

The open database transaction keeps the locks alive across statements. Reusing its connection makes the later statements participate in that same transaction. With auto-commit on and no surrounding transaction, PostgreSQL would end the `SELECT ... FOR UPDATE` transaction when the statement finishes. The next `UPDATE` would run in a different transaction and would not inherit the lock. Calling the annotated method directly from another method on the same bean also bypasses the proxy in Spring’s default proxy mode; the annotation does not start a transaction on that call.

### From Row Lookup to Wait Queue

PostgreSQL parses and plans the locking statement, then executes it in the backend process assigned to the connection. A primary-key lookup can use the index to find the row; the planner may still prefer a different scan for a tiny table. Either way, finding a matching row and gaining the right to lock it are separate steps.

PostgreSQL stores ordinary row-lock information in the header of the stored row version, also called a *tuple*. It does not keep one permanent shared lock-table entry for every locked row. When a competing backend has to wait for the row’s current locker or updater, it commonly waits on that transaction’s ID in the shared lock manager. You can therefore see a `transactionid` wait in diagnostic output even though the resource your code cares about is an account row.

At PostgreSQL’s default `READ COMMITTED` isolation level, if the holder commits an update while the locking read waits, the waiting statement can follow the new row version and recheck its `WHERE` condition. In this example the ID does not change, so the read can return the new balance once it locks that version. If the holder deletes the row and commits, the locking read returns no row. The result is not a promise that the row still looks as it did when the query first began.

### From Wait Queue to Deadlock Error

A *wait-for graph* represents waiting transactions as dependencies: a directed edge from A to B means A cannot proceed until B releases a conflicting lock or clears the blocking queue position. PostgreSQL has the information it needs in its lock holders and wait queues. PostgreSQL normally runs its general deadlock check after a lock wait reaches `deadlock_timeout`, rather than checking every short wait. It can detect certain simple deadlocks immediately, such as when two sessions try to upgrade incompatible lock requests on the same object.

`deadlock_timeout` is the delay before that check, not a deadline for getting the lock. If there is no cycle and no other timeout applies, the request can keep waiting. If PostgreSQL cannot resolve a deadlock by reordering eligible wait queues, it raises `40P01` in one transaction. In the example, each backend needs a lock held by the other, so changing queue order cannot help. PostgreSQL aborts the failed transaction, releases its locks, and lets the surviving transaction proceed.

The JDBC driver reports the error as a `SQLException` with its SQLSTATE. `JdbcTemplate` translates it into a Spring `DataAccessException`, a runtime exception. Let it escape the transactional method so the interceptor can roll back and clean up the connection. Do not catch it and run the same statements on the failed transaction: PostgreSQL has already aborted that transaction’s work.

### See It Yourself

Set an application name in each `psql` session before repeating the exercise so you can find them from a third session. For the easiest observation window, pause after A’s second update starts waiting and before submitting B’s second update. `pg_stat_activity` shows backend activity; `pg_blocking_pids` reports the server process IDs that block a particular backend.

```sql
-- Session A, before BEGIN:
SET application_name = 'transfer-a';

-- Session B, before BEGIN:
SET application_name = 'transfer-b';

-- Observer session, while A is waiting:
SELECT pid, application_name, state, wait_event_type, wait_event,
       pg_blocking_pids(pid) AS blocked_by, query
FROM pg_stat_activity
WHERE application_name IN ('transfer-a', 'transfer-b')
ORDER BY application_name;
```

Look for `Lock` in `wait_event_type` on the blocked backend and B’s process ID in A’s `blocked_by` array. B can be `idle in transaction`: it has finished its last statement and is waiting for the client, but it still holds its lock. If you control the server settings, enable `log_lock_waits` to have PostgreSQL log waits that reach `deadlock_timeout`. Use the logs to investigate cycles that disappear before you can query the activity view.

**Key points**
- Spring creates the proxy at startup and acquires the transaction’s connection at call time.
- A row conflict often appears in PostgreSQL diagnostics as a wait on a transaction ID.
- `deadlock_timeout` schedules a check; it does not bound how long a lock wait can last.

## Bound the Wait and Retry the Transaction

Consistent ordering allows waiting; it does not create capacity. If hundreds of transfers need account 101, each one competes for the same lock. A blocked request holds a database connection even while Java is doing no useful work. Enough blocked requests can fill the connection pool, the set of reusable database connections, and delay unrelated requests before they even reach PostgreSQL. Adding connections does not make the hot row writable by more than one transaction at a time.

Keep the time between the first lock and commit short. Validate the amount before database work. Do not hold an account lock while calling a payment provider or waiting for another service. Track transaction duration, pool acquisition time, and lock waits separately: a slow request might be waiting to borrow a connection, rather than waiting for a database lock.

```mermaid
flowchart TD
    A["Transfer attempt"] -->|"commit confirmed"| S["Return success"]
    A -->|"call throws"| R["Finish transaction cleanup"]
    R -->|"40P01 with attempts left"| W["Wait with jitter"]
    W --> N["Start fresh transaction"]
    N --> A
    R -->|"other error or no attempts left"| F["Report error without retrying"]
```
1. **Transfer attempt** runs the locking reads and writes in one transaction. After confirmed commit, **Return success** reports the completed transfer.
2. If the call throws, let Spring **Finish transaction cleanup** before deciding whether to retry. A `40P01` confirms a deadlock abort; a lost commit response does not confirm a rollback.
3. If PostgreSQL detected a deadlock and attempts remain, **Wait with jitter** delays the retry by a small random amount. Randomness reduces the chance that competing requests all retry together.
4. **Start fresh transaction** sends control back to **Transfer attempt**. The new attempt reads current balances and takes its own locks.
5. For any other error, or when no attempts remain, **Report error without retrying**. If the commit outcome is unknown, do not report that the transfer was rolled back.

### Give Lock Waits a Budget

`lock_timeout` bounds each attempt to acquire a PostgreSQL lock. `statement_timeout` bounds the entire statement, including lock waits. Neither is an end-to-end request deadline: four statements can each consume time, and neither setting covers connection pool acquisition or application-side delays. Choose values from your request budget and keep enough time for rollback and, if appropriate, a retry.

```sql
BEGIN;
SET LOCAL lock_timeout = '300ms';       -- Applies to each lock acquisition.
SET LOCAL statement_timeout = '2s';    -- Applies to each statement.

SELECT balance_cents FROM accounts WHERE id = 101 FOR UPDATE;
SELECT balance_cents FROM accounts WHERE id = 202 FOR UPDATE;

ROLLBACK;
```

For a Java transaction that needs these settings, execute the `SET LOCAL` statements through the same `JdbcTemplate` at the beginning of the transactional method, before the locking reads. PostgreSQL clears them when the transaction ends, so the next borrower of the pooled connection does not inherit them. The values are illustrations, not defaults. A short `lock_timeout` can expire before PostgreSQL checks for a deadlock. That produces SQLSTATE `55P03` (`lock_not_available`), not `40P01`; count them separately.

### Retry Outside the Transaction

The wrong boundary is a loop inside `transfer` that catches `DataAccessException` and tries again on the same connection and transaction. The original debit may have executed before the deadlock, but PostgreSQL has aborted all work in that attempt. Retrying only the credit cannot reconstruct the transfer. Start the entire unit again after Spring finishes rolling it back.

```java
package com.example.accounts;

import java.sql.SQLException;
import java.time.Duration;
import java.util.concurrent.ThreadLocalRandom;

import org.springframework.dao.DataAccessException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionSynchronizationManager;

@Service
public class TransferRetrier {
    private static final int MAX_ATTEMPTS = 3;
    private final OrderedTransferService transfers;

    public TransferRetrier(OrderedTransferService transfers) {
        this.transfers = transfers;
    }

    public void transfer(long senderId, long recipientId, long cents)
            throws InterruptedException {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Call the retrier outside a transaction");
        }

        for (int attempt = 1; ; attempt++) {
            try {
                transfers.transfer(senderId, recipientId, cents); // New transaction per call.
                return;
            } catch (DataAccessException failure) {
                if (attempt == MAX_ATTEMPTS || !isDeadlock(failure)) {
                    throw failure;
                }
                long delayMillis = ThreadLocalRandom.current().nextLong(20, 61);
                Thread.sleep(Duration.ofMillis(delayMillis));
            }
        }
    }

    private static boolean isDeadlock(Throwable failure) {
        for (Throwable cause = failure; cause != null; cause = cause.getCause()) {
            if (cause instanceof SQLException sql && "40P01".equals(sql.getSQLState())) {
                return true;
            }
        }
        return false;
    }
}
```

The separate bean matters. The default transaction behavior joins an existing transaction when there is one, so the guard prevents the loop from accidentally joining the caller’s transaction. Each call crosses the service proxy, which finishes rollback before control reaches the catch block. The example retries deadlocks raised by the JDBC statements and allows interruption to cancel the delay. It does not add a total request deadline; a production caller should stop starting attempts when it no longer has time to finish them.

Do not extend the same retry rule to every database error. A lost connection near commit can leave the outcome unknown to the caller: PostgreSQL may have committed before the client lost the response. To safely repeat a transfer after an unknown outcome, use an *idempotency key*, a caller-supplied identifier recorded with the transfer so the same request cannot apply twice. A known deadlock abort and an unknown commit outcome need different recovery rules.

**Key points**
- Lock waits occupy pooled connections, so contention on one account can delay unrelated requests.
- `SET LOCAL` bounds waits without leaving settings on the connection for its next borrower.
- Retry a known deadlock from outside the failed transaction, with a bounded number of attempts.

## What Locking and Deadlocks Are NOT

```mermaid
flowchart TD
    Q["What is the symptom?"] -->|"one-way wait"| W["Contention"]
    Q -->|"cyclic wait"| D["Deadlock"]
    Q -->|"plain SELECT reads old value"| V["Committed row version"]
    Q -->|"busy work row omitted"| S["Skip locked row"]
```
1. **What is the symptom?** starts with what the database operation did: waited, read an earlier value, or left a row out.
2. A one-way wait means **Contention**. The holder can still finish and release the lock without waiting for the blocked transaction.
3. A cyclic wait means **Deadlock**. None of the transactions in the cycle can finish without intervention.
4. If a plain `SELECT` reads an earlier value while an update is in progress, it can be reading a **Committed row version**, not bypassing a rule about concurrent writers.
5. If a query deliberately leaves out a busy work row, **Skip locked row** describes the selection rule. It is not evidence that the omitted row was missing or that the query solved a deadlock.

### A Slow Wait Is Not a Deadlock

A reporting script that leaves a transaction open after a write can block transfers for minutes without a cycle. Deadlock detection has nothing to break. Identify the holder first. If it is your session, commit or roll back; if it belongs to the application, find why the transaction remains open. Retrying all blocked transfers while that session still holds the lock increases load without changing the cause.

### A Row Lock Is Not a Read Ban

PostgreSQL uses *multiversion concurrency control*, meaning it can keep more than one version of a row so different transactions can see the version appropriate to their reads. While a debit is uncommitted, a plain `SELECT` can read the previously committed balance. A `SELECT ... FOR UPDATE` is different: it asks for the right to lock the matching row, so it waits for a conflicting writer. Do not substitute a plain read if the balance must stay unchanged between the check and your write.

### `SKIP LOCKED` Is Not a Transfer Fix

`SKIP LOCKED` tells a locking query to omit rows whose row-level locks it cannot take immediately. It is useful when several workers can claim different jobs from a queue. It is wrong for a transfer that needs a specific account: “another transaction is using this account” is not “this account does not exist.”

```sql
-- Wrong for transfers: a busy account looks absent.
SELECT balance_cents FROM accounts WHERE id = 101 FOR UPDATE SKIP LOCKED;

-- Right when the transfer requires this exact account.
SELECT balance_cents FROM accounts WHERE id = 101 FOR UPDATE;

-- Right when a worker can take any available ready job.
SELECT id FROM jobs WHERE status = 'ready'
ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED;
```

In the queue example, assume a `jobs` table with a primary key `id` and a `status` column. Mark the selected job as claimed in the same transaction before committing, or another worker can select it when the lock is released. If the transfer API instead wants to fail immediately when a required row is busy, `FOR UPDATE NOWAIT` reports a lock error rather than making the account appear absent.

**Key points**
- Diagnose a long wait by finding the holder before treating it as a deadlock.
- A plain read and a locking read make different promises about concurrent writers.
- Skip busy rows only when another row is an acceptable substitute.

## Putting It All Together

Rehearse the fix with the same two transfers that caused the failure. In session A, start a transaction and lock account 101. In session B, begin the reverse transfer and also request account 101 first. B waits without holding account 202. A can take account 202, write both balances, and commit. Only then does B proceed to account 202.

```mermaid
sequenceDiagram
    participant A as Transfer A
    participant P as PostgreSQL
    participant B as Transfer B
    A->>P: Lock 101
    P-->>A: Grant 101
    B->>P: Lock 101
    A->>P: Lock 202
    P-->>A: Grant 202
    A->>P: Update both and commit
    P-->>B: Grant 101
    B->>P: Lock 202
    P-->>B: Grant 202
    B->>P: Update both and commit
```
1. **Transfer A** requests account 101. **PostgreSQL** grants the lock because neither transfer holds it yet.
2. **Transfer B** requests account 101 first as well. **PostgreSQL** queues B instead of letting it proceed to account 202.
3. **Transfer A** requests account 202. **PostgreSQL** grants it because B is still waiting at 101.
4. **Transfer A** updates both accounts and commits. **PostgreSQL** releases A’s locks, allowing B’s request for 101 to succeed.
5. **Transfer B** requests account 202. **PostgreSQL** grants the lock now that A has finished.
6. **Transfer B** checks the sender’s current balance, updates both accounts, and commits. Neither transfer encountered a cycle.

For a repeatable check, use explicit lock statements to control the interleaving instead of hoping two requests happen to arrive together. Start with the original balances, and use the following transactions in two `psql` sessions. Run A through its first locking read, then B through its first locking read. While B waits, finish A. Then finish B.

```sql
-- Session A: pause after locking 101 to let B request it.
BEGIN;
SELECT balance_cents FROM accounts WHERE id = 101 FOR UPDATE;
SELECT balance_cents FROM accounts WHERE id = 202 FOR UPDATE;
UPDATE accounts SET balance_cents = balance_cents - 1000 WHERE id = 101;
UPDATE accounts SET balance_cents = balance_cents + 1000 WHERE id = 202;
COMMIT;

-- Session B: requests 101 first even though it debits 202.
BEGIN;
SELECT balance_cents FROM accounts WHERE id = 101 FOR UPDATE;
SELECT balance_cents FROM accounts WHERE id = 202 FOR UPDATE;
UPDATE accounts SET balance_cents = balance_cents - 700 WHERE id = 202;
UPDATE accounts SET balance_cents = balance_cents + 700 WHERE id = 101;
COMMIT;
```

Run the balance check from a new transaction after both commits:

```sql
SELECT id, balance_cents FROM accounts ORDER BY id;
SELECT sum(balance_cents) AS total_cents FROM accounts;
```

Account 101 should have `9700` cents and account 202 should have `10300` cents. The total should still be `20000`. Checking only the total would miss a transfer that never ran. Checking only that both calls returned would miss incorrect balance changes. Verify both outcomes and, during the pause, verify that B is blocked by A rather than holding account 202.

Before shipping a new write path, list the resources it can lock and compare their acquisition order with the paths already in production. Keep an eye on the locks introduced by related writes, not just the `FOR UPDATE` statements you can see. The order prevents the cycle you can reason about; short transactions, lock budgets, and bounded retries limit the damage from contention and cycles elsewhere.

**Key points**
- Test the order with two sessions and a controlled pause rather than relying on timing luck.
- Verify that both transfers committed, both balances are correct, and the total is unchanged.
- Review lock order when new write paths touch the same rows or related tables.
