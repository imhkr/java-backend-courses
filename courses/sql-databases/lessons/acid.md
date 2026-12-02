# ACID

Account 1 has $100. Account 2 has $40. Your Java service moves $30 by issuing two SQL statements: one subtracts from Account 1, the other adds to Account 2. In your first implementation, each statement commits on its own. The application process dies between them. When it restarts, the balances are $70 and $40.

You fix that by putting both statements in a transaction: one unit of database work that ends with a commit, which accepts the changes, or a rollback, which discards them. Now the transfer leaves either the original $100 and $40 or the new $70 and $70.

Then two customers try to spend the same $100 at once. Both requests read the balance before either writes it. Putting each request in its own transaction does not make that stale calculation correct. You still need a rule for how the two requests compete for the same money.

Finally, a customer retries after losing the response. The database may have committed the first transfer even though the customer never got a receipt. To know whether to move the money, your service needs a durable record of which request it applied.

**ACID is the set of four guarantees—atomicity, consistency, isolation, and durability—that describe how a database transaction applies changes, preserves declared rules, interacts with concurrent work, and survives failure.**

## The Contract for a Money Transfer

Start with the rule your customer cares about: moving $30 must not create or destroy $30. The example uses one currency and stores amounts as integer cents. A successful transfer subtracts and adds the same positive amount. Neither account may end up below zero. A rule that must hold in every valid committed state is called an *invariant*.

```mermaid
flowchart TD
    Start["Start with $100 and $40"] --> Separate["Commit the debit alone"]
    Separate --> Lost["Crash leaves $70 and $40"]
    Start --> Together["Put debit and credit in one transaction"]
    Together -->|PostgreSQL rolls back| Unchanged["Keep $100 and $40"]
    Together -->|Commits successfully| Moved["Keep $70 and $70"]
```
1. **Start with $100 and $40** gives both implementations the same balances.
2. **Commit the debit alone** makes Account 1’s $70 a committed balance before the credit runs. **Crash leaves $70 and $40** because the second statement never runs, and restarting does not undo the first commit.
3. **Put debit and credit in one transaction** gives both changes the same commit boundary. If PostgreSQL rolls back the transaction, **Keep $100 and $40** is the result. An application crash alone does not establish that outcome if `COMMIT` was already sent.
4. If that transaction commits successfully, **Keep $70 and $70** is the result. There is no committed state in which only the debit from this transfer took effect.

Here is the original mistake. PostgreSQL’s `psql` client normally uses *autocommit*: outside an explicit transaction, each successful statement commits on its own. This is an illustration, not a script to run against the lab.

```sql
UPDATE account_balance
SET balance_cents = balance_cents - 3000
WHERE account_id = 1; -- Wrong: the debit has its own commit.

UPDATE account_balance
SET balance_cents = balance_cents + 3000
WHERE account_id = 2;
```

**Atomicity** answers which changes take effect: all the changes in the transaction, or none. It does not decide whether the changes are the right ones. If you subtract 3,000 cents and add 300, the database can commit that mistake atomically.

**Consistency** is about the rules that hold at commit. A database *constraint* is a rule the database enforces, such as a `CHECK` that prevents negative balances. The transfer service is responsible for the cross-row rule that the debit and credit use the same amount. PostgreSQL does not infer that rule from two `UPDATE` statements.

**Isolation** controls what concurrent transactions can see and how their operations interact. PostgreSQL’s `READ COMMITTED` isolation level does not expose another transaction’s unfinished changes. It does allow two reads in the same transaction to see different committed states. That distinction matters when the first read is the basis for a later write.

**Durability** answers what happens after a successful commit. With PostgreSQL configured to flush commits to reliable local storage, a database crash and restart does not erase the transfer. That does not mean the client received the response, or that the transfer reached a replica, a second server that keeps a copy of the database.

**Key points**
- One boundary makes the debit and credit atomic; it does not make their amounts correct.
- Put enforceable invariants in the schema and make the remaining invariants explicit in the write path.
- A durable commit and a received response are different events.

## Write the Transfer as One Transaction

Use three kinds of data: account balances, the inputs to a transfer, and a *request ID* that the caller creates once for that transfer. Store that ID with the inputs in the same transaction as the balance changes. A repeat with the same ID and inputs should report that the transfer already applied, without moving the money again. That property is called *idempotency*.

Save this as `db/schema.sql` for the lab. A primary key identifies a row and rejects duplicate keys. Here, it also lets PostgreSQL settle which concurrent transaction can claim a particular request ID.

```sql
BEGIN;

CREATE TABLE account_balance (
    account_id bigint PRIMARY KEY,
    balance_cents bigint NOT NULL CHECK (balance_cents >= 0)
);

CREATE TABLE transfer_request (
    request_id uuid PRIMARY KEY,
    sender_id bigint NOT NULL,
    recipient_id bigint NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents > 0),
    CHECK (sender_id <> recipient_id)
);

INSERT INTO account_balance (account_id, balance_cents)
VALUES (1, 10000), (2, 4000);

COMMIT;
```

The service claims the request ID before moving money. It then locks both account rows in increasing ID order. A row lock makes competing writers wait until the transaction ends. Ordering by ID rather than by sender makes `1 → 2` and `2 → 1` take the two locks in the same order.

```mermaid
flowchart TD
    Start["Begin transfer"] --> Claim["Claim request ID"]
    Claim -->|Already recorded| Compare["Compare saved inputs"]
    Compare -->|Same inputs| Replay["Finish without moving money"]
    Compare -->|Different inputs| Abort["Roll back"]
    Claim -->|New request| Lock["Lock accounts by ID"]
    Lock -->|Both found| Debit["Debit sender"]
    Lock -->|Account missing| Abort
    Debit -->|Insufficient funds| Abort
    Debit -->|One row updated| Credit["Credit recipient"]
    Credit -->|Write fails| Abort
    Credit -->|Write succeeds| Commit["Commit transfer"]
```
1. **Begin transfer** opens the transaction. **Claim request ID** tries to insert the request row, so the receipt and the eventual balance changes share a commit boundary.
2. If the ID is already recorded, **Compare saved inputs** checks the sender, recipient, and amount. Identical inputs lead to **Finish without moving money**. Different inputs lead to **Roll back** because the ID cannot authorize a different transfer.
3. If the request is new, **Lock accounts by ID** locks the lower ID before the higher one. If an account is missing, **Roll back** removes the uncommitted request row too.
4. Once both accounts are found, **Debit sender** subtracts only if the current balance covers the amount. Insufficient funds leads to **Roll back** rather than leaving a receipt for a transfer that did not happen.
5. If one row was debited, **Credit recipient** adds the same amount. A failed credit leads to **Roll back**; a successful credit leads to **Commit transfer**, which makes all three changes take effect together.

Spring’s `JdbcTemplate` runs the SQL and reports how many rows a write affected. `TransactionTemplate` runs a callback inside a transaction. When the callback returns normally, the template calls the transaction manager’s `commit` method. A rollback-only transaction does not commit, and a participating scope leaves the physical commit to the outer transaction. This example calls the service with no transaction already in progress, so the service owns the commit boundary. The last section wires it to the database and runs it.

```java
package com.example.acid;

import java.util.Objects;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

@Service
public class TransferService {

    public enum Outcome {
        APPLIED,
        ALREADY_APPLIED
    }

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;

    public TransferService(JdbcTemplate jdbc, JdbcTransactionManager transactionManager) {
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(transactionManager);
        this.transactions.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
    }

    public Outcome transfer(UUID requestId, long senderId, long recipientId, long amountCents) {
        Objects.requireNonNull(requestId, "requestId");
        if (senderId == recipientId || amountCents <= 0) {
            throw new IllegalArgumentException("Use distinct accounts and a positive amount");
        }

        return Objects.requireNonNull(transactions.execute(status -> {
            int claimed = jdbc.update("""
                    INSERT INTO transfer_request (request_id, sender_id, recipient_id, amount_cents)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT (request_id) DO NOTHING
                    """, requestId, senderId, recipientId, amountCents);

            if (claimed == 0) {
                Boolean sameInputs = jdbc.queryForObject("""
                        SELECT sender_id = ? AND recipient_id = ? AND amount_cents = ?
                        FROM transfer_request
                        WHERE request_id = ?
                        """, Boolean.class, senderId, recipientId, amountCents, requestId);
                if (!Boolean.TRUE.equals(sameInputs)) {
                    throw new IllegalArgumentException("Request ID already used with different inputs");
                }
                return Outcome.ALREADY_APPLIED;
            }

            lockAccount(Math.min(senderId, recipientId)); // Lock order is independent of direction.
            lockAccount(Math.max(senderId, recipientId));

            int debited = jdbc.update("""
                    UPDATE account_balance
                    SET balance_cents = balance_cents - ?
                    WHERE account_id = ? AND balance_cents >= ?
                    """, amountCents, senderId, amountCents);

            if (debited != 1) {
                throw new IllegalStateException("Insufficient funds"); // Abort the entire callback.
            }

            int credited = jdbc.update("""
                    UPDATE account_balance
                    SET balance_cents = balance_cents + ?
                    WHERE account_id = ?
                    """, amountCents, recipientId);

            if (credited != 1) {
                throw new IllegalStateException("Recipient was not credited");
            }

            return Outcome.APPLIED;
        }));
    }

    private void lockAccount(long accountId) {
        jdbc.queryForObject("""
                SELECT account_id
                FROM account_balance
                WHERE account_id = ?
                FOR UPDATE
                """, Long.class, accountId);
    }
}
```

`FOR UPDATE` asks PostgreSQL to lock the selected row. `queryForObject` expects one row and throws if the account is missing. The sender’s `UPDATE` checks the balance in the database, where the row is locked, rather than trusting a number read earlier into Java. An update count of zero is not itself a SQL error; the service must turn it into a failure.

If two callers claim the same ID at once, the second insert can wait for the first transaction. If the first commits, the second insert skips the conflicting row. Under `READ COMMITTED`, the following `SELECT` gets a new view of committed data and can read the winner’s inputs, even if the insert’s initial view did not include them. If the first rolls back, the second can claim the ID itself. This assumes request rows are retained while callers may still retry.

The receipt records a successful application, not every attempt. Insufficient funds rolls the receipt back, so another attempt with that ID can succeed after a deposit. If your API promises that a rejection is permanent for a given ID, record that outcome explicitly rather than treating a missing receipt as a saved rejection.

**Key points**
- Save the request ID and the balance changes in one transaction.
- Take account locks in a stable order and check the write counts that carry business meaning.
- Let a failure escape the callback so Spring rolls back the earlier writes.

## Under the Hood

Follow the line `transactions.execute(...)` from the Java thread to the data PostgreSQL must preserve. The diagram shows a new, successful request on a primary database with synchronous local commits.

```mermaid
sequenceDiagram
    participant S as Service
    participant T as Template
    participant J as Spring JDBC
    participant P as Postgres
    participant W as WAL storage
    S->>T: Execute transfer callback
    T->>J: Begin via transaction manager
    J-->>T: Return TransactionStatus (connection bound)
    T->>S: Run callback
    loop Each SQL statement
        S->>J: Call JdbcTemplate
        J->>P: Execute SQL
        P-->>J: Return rows or update count
        J-->>S: Return statement result
    end
    S-->>T: Return outcome
    T->>J: Commit via transaction manager
    J->>P: Send COMMIT
    P->>W: Flush WAL through commit
    W-->>P: Confirm flush
    P-->>J: Confirm commit
    J->>J: Unbind and release connection
    J-->>T: Commit call returns
    T-->>S: Return outcome to service
```
1. **Service** asks **Template** to execute the transfer callback. **Template** delegates transaction creation to the manager in **Spring JDBC**. The manager binds the connection to the current thread and returns a `TransactionStatus` to **Template**.
2. **Template** runs the callback in **Service**. For each statement, **Service** calls `JdbcTemplate` in **Spring JDBC**. The driver sends the SQL to **Postgres** on the same connection each time.
3. **Postgres** returns rows or an update count to **Spring JDBC**, which gives the statement result back to **Service**. The callback uses those results to decide what it should do next.
4. **Service** returns the outcome to **Template**, but the transfer has not committed yet. **Template** asks **Spring JDBC** to commit through the transaction manager. The driver sends `COMMIT` to **Postgres**.
5. **Postgres** flushes its write-ahead log, or WAL, through the commit record to **WAL storage**. Once **WAL storage** confirms the flush, **Postgres** can finish the transaction and confirm the commit to **Spring JDBC**.
6. **Spring JDBC** unbinds and releases the connection, then returns from the commit call to **Template**. Only then does **Template** return the outcome to **Service**.

### Startup Builds the Tools, Not the Transaction

Spring Boot builds a `DataSource`, an object that supplies JDBC connections. In this lab it uses HikariCP, a connection pool that lends and reuses connections. Spring builds a `JdbcTemplate` for that `DataSource`, and the application wires a `JdbcTransactionManager` to the same one. The service builds one `TransactionTemplate` with its isolation setting. None of those shared objects is the transaction for a particular transfer.

At run time, `TransactionTemplate.execute` asks the manager for a transaction. For a new one, `DataSourceTransactionManager.doBegin`, inherited by `JdbcTransactionManager`, obtains a connection, applies the isolation setting as needed, and disables JDBC autocommit. It binds a `ConnectionHolder` through `TransactionSynchronizationManager`. The binding is an entry in a thread-local resource map, keyed by the `DataSource`.

`JdbcTemplate` obtains its connection through `DataSourceUtils`, which finds that binding. This is why the insert, locks, and updates share one connection even though the service never passes one around. The PostgreSQL JDBC driver starts the server-side transaction as it begins executing work in manual-commit mode. Moving a write to a different Java thread does not carry the connection binding with it. Also, `TransactionTemplate` joins an existing transaction by default; in that case the outer caller owns the commit, not this method.

### Visibility and Commit Are Different Jobs

On the server, a PostgreSQL backend process handles each physical client connection. At `READ COMMITTED`, each ordinary `SELECT` gets a fresh *snapshot*: a view that determines which row versions it can see. An `UPDATE` or `SELECT ... FOR UPDATE` also starts from a statement snapshot, but it can wait for a concurrent updater and then recheck a newer committed version of a target row. PostgreSQL stores row versions with transaction information. An update creates a new version, while concurrent ordinary reads can still see the earlier committed version. The updating transaction can see its own changes.

That is why one `SELECT` of both account rows cannot see this transfer’s debit without its credit. A different statement issued later can see a newer committed state. Writers compete differently: a writer that needs a locked row can wait for the owning transaction to finish. In this design, the next transfer on those accounts takes its locks and tests the balance after the previous writer has finished.

PostgreSQL does not need to flush every modified table or index page before acknowledging a commit. It records changes in the WAL and ensures the corresponding log is durable before a modified data page needs to be written durably. For ordinary logged tables, with `fsync` enabled and `synchronous_commit` set to `on`, a successful commit waits for the required WAL flush. Several commits can be covered by one flush; that saves storage work without making those transactions one unit.

After a crash, PostgreSQL can replay WAL to restore changes that had not yet reached the data files. Replaying a physical change is not the same as making it visible: a row version from a transaction without a recovered commit does not become a committed row. This is why durability does not require writing every changed page at commit, and atomicity does not require physically undoing every changed byte on rollback.

If the callback throws an uncaught runtime exception, `TransactionTemplate` takes the rollback path rather than the commit path. If you catch the insufficient-funds exception *inside* the callback and return normally, you can commit the request row without moving money. PostgreSQL cannot correct that mistake: a zero-row debit was valid SQL and never put the database transaction in an error state.

### See It Yourself

After loading the lab schema, open two `psql` sessions against the same database. In the first, make a change and leave the transaction open:

```sql
BEGIN;
UPDATE account_balance
SET balance_cents = balance_cents - 100
WHERE account_id = 1; -- Leave this uncommitted for the observation.
```

In the second, run an ordinary read, then a locking read:

```sql
SELECT balance_cents FROM account_balance WHERE account_id = 1;

SELECT balance_cents FROM account_balance WHERE account_id = 1 FOR UPDATE;
```

The ordinary read returns the last committed balance. The locking read waits. While it waits, run this in the first session to identify the blocked backend and its blocker:

```sql
SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
  AND cardinality(pg_blocking_pids(pid)) > 0;

ROLLBACK;
```

The locking read in the second session can now finish. It sees the balance without the uncommitted subtraction. For the Java side, put a breakpoint in `DataSourceTransactionManager.doBegin`, then in `DataSourceUtils.doGetConnection`. Step through a transfer and watch the statements reuse the connection bound during transaction startup.

**Key points**
- Spring binds a JDBC connection to the current thread for the transaction.
- Snapshots govern what readers see; row locks govern which writers wait.
- A durable commit requires the relevant WAL to be flushed, not every changed data page.

## Plan for Contention and Uncertain Commits

A busy account is a shared resource. A transfer that holds its row locks while waiting on a network call delays every competing writer. Those waiting requests can also occupy pool connections, so unrelated requests may start waiting for a connection even when their own account rows are free. Validate inputs before the transaction, keep SQL work short, and leave network calls out of the locked region.

Consistent lock order prevents the reverse-order cycle on these two account rows. It does not protect you if another write path locks the same resources in a different order. A *deadlock* is a cycle of transactions that cannot continue because each is waiting for another. PostgreSQL breaks a deadlock by aborting a participant. The application must decide whether to start over.

```mermaid
flowchart TD
    Attempt["Transfer attempt"] -->|Success received| Accept["Use the returned outcome"]
    Attempt -->|Confirmed abort| Classify["Classify the failure"]
    Classify -->|Transient and budget remains| Retry["Retry in a fresh transaction"]
    Classify -->|Permanent or budget spent| Stop["Return the failure"]
    Attempt -->|Reply lost around commit| Unknown["Outcome unknown"]
    Unknown --> Replay["Repeat with the same request ID and inputs"]
    Replay -->|Committed receipt found| Match["Compare saved inputs"]
    Match -->|Same inputs| Replayed["Report ALREADY_APPLIED"]
    Match -->|Different inputs| Conflict["Reject conflicting request ID"]
    Replay -->|Request ID claimed| Apply["Attempt the transfer"]
```
1. **Transfer attempt** can produce a success reply, a confirmed abort, or an unknown commit outcome. If success arrives, **Use the returned outcome** distinguishes a new application from a replay.
2. For a confirmed abort, **Classify the failure**. If the cause is transient and there is enough time left, **Retry in a fresh transaction** so all reads and writes are reconsidered. If the cause is permanent or time has run out, **Return the failure**.
3. Losing the reply around commit gives **Outcome unknown**. **Repeat with the same request ID and inputs** so the database can decide whether that transfer is already recorded.
4. If the receipt exists, **Compare saved inputs**. Report `ALREADY_APPLIED` only if they match; otherwise reject the conflicting request ID. Neither branch moves money. If the retry claims the ID, **Attempt the transfer** in that transaction. If the database remains unreachable, the outcome remains unknown.

PostgreSQL reports errors using five-character `SQLSTATE` codes. `40P01` identifies a deadlock; `40001` identifies a serialization failure, where PostgreSQL could not allow that execution to commit under its isolation rules. Both can justify retrying the whole transaction with a small attempt limit and randomized pauses. Do the waiting outside the transaction. Do not retry a failed statement inside the aborted transaction, and do not classify insufficient funds as a transient database error.

A connection failure around `COMMIT` is different from a confirmed abort. PostgreSQL might have flushed the commit and sent the reply just before connectivity failed. A fresh request ID would authorize a second transfer. Reuse the original ID against the primary. A missing receipt in a single read is not sufficient proof that an earlier attempt cannot still commit; the unique constraint handles that race when the retry tries to insert.

Check the production settings on the connections that perform transfers, not just in a server configuration file:

```sql
SHOW fsync;
SHOW synchronous_commit; -- A session can override the server default.
```

Turning `synchronous_commit` off can acknowledge work before its WAL record is flushed, allowing a crash to lose recently acknowledged transactions. Even with synchronous local commits, promoting a replica that has not received the change can lose the transfer and its receipt together. If the business must survive loss of the primary, verify the replication and promotion guarantees separately from local ACID.

**Key points**
- Long transactions convert hot rows into lock queues and can exhaust connection pools.
- Retry a confirmed transient abort from the start, with a limit and a pause outside the transaction.
- Treat a lost commit reply as unknown and keep the original request ID.

## What ACID Is NOT

```mermaid
flowchart TD
    Commit["One database transaction"] --> Rules["Enforces declared database rules"]
    Commit --> Isolation["Follows the chosen isolation level"]
    Commit --> Scope["Commits work inside its boundary"]
```
1. **One database transaction** is the boundary that groups the receipt, debit, and credit.
2. **Enforces declared database rules** means PostgreSQL checks rules you actually defined. It does not infer what your business meant to do.
3. **Follows the chosen isolation level** means concurrency follows defined visibility and conflict rules. It does not mean all requests run one at a time.
4. **Commits work inside its boundary** means this commit controls the PostgreSQL writes. It does not accept or undo work already done in another system.

### A Rulebook for Your Business

Consider a client that reads $100, computes $70 in Java, and writes the result later. A competing transfer can spend some of that $100 in between. Even if both transactions obey the nonnegative-balance constraint, writing the old calculation can overwrite the competing debit.

```sql
-- Wrong: 7000 was computed from a balance read earlier.
UPDATE account_balance SET balance_cents = 7000 WHERE account_id = 1;

-- Right for this debit: check and change the current value together.
UPDATE account_balance
SET balance_cents = balance_cents - 3000
WHERE account_id = 1 AND balance_cents >= 3000;
```

These are alternatives, not consecutive steps. The second statement uses the row’s current value and reports zero updated rows if the current balance is too low. In a transfer, it still belongs inside the transaction, and the service must stop before crediting if it updates no row.

### A Promise of Serial Execution

A transaction at `READ COMMITTED` can read Account 1 twice and get different answers if another transaction commits between the reads. Both answers were committed when their statements began. That is not a half-committed transfer. It is the difference between one snapshot per statement and one view for a longer unit of work.

If a rule depends on a set that can change, locking two known rows may not be sufficient. For example, two transfers on different accounts might both check the same daily spending limit by reading a set of earlier transfers. Neither locks a row the other needs. Design a shared row to coordinate that rule, or consider `SERIALIZABLE`, which requires committed results consistent with some one-at-a-time ordering and can abort transactions to achieve it. The stronger level still requires a retry plan.

### Exactly-Once Effects Across Systems

If you send a notification from inside the transaction and then the credit fails, PostgreSQL can roll back the debit but cannot unsend the notification. Sending after commit avoids that false notification but creates a new gap: the process can die after commit and before sending.

If delivery matters, consider an *outbox*: a database table containing messages to send. Insert the notification intent in the same transaction as the transfer, then let a separate worker send it after commit. Duplicate delivery is still possible if that worker sends successfully and dies before recording success. The receiver needs a way to recognize the same message again.

**Key points**
- A valid committed state can still violate a rule the application failed to express.
- Choose isolation and locking for the invariant, not just for the individual statements.
- A database commit can record an intent to notify; it cannot make external delivery exactly once.

## Putting It All Together

Test the boundary with a failure that happens *after* the debit succeeds. An insufficient-funds test is useful, but it only proves that the service stopped before crediting. To prove rollback, make the recipient reject a credit that would otherwise succeed, then inspect both balances and the receipt table.

```mermaid
flowchart TD
    Seed["Seed $100 and $40"] --> Submit["Submit the $30 transfer"]
    Submit --> Repeat["Repeat the same request"]
    Repeat --> Force["Force the next credit to fail"]
    Force --> Check["Check balances and receipts"]
```
1. **Seed $100 and $40** establishes the two balances and an empty receipt table.
2. **Submit the $30 transfer** should produce one receipt and leave both accounts at $70.
3. **Repeat the same request** should report that it already applied and leave the same balances and receipt.
4. **Force the next credit to fail** uses a temporary database constraint and a new request ID, so the service reaches the debit and credit path.
5. **Check balances and receipts** verifies that the second debit disappeared and that the failed request did not leave a receipt.

Use Java 25, a Gradle 9 release that supports Java 25 and the Spring Boot plugin (not Gradle 9.0), and a disposable PostgreSQL database. Put the service in `src/main/java/com/example/acid/TransferService.java`. Use this `build.gradle`:

```groovy
plugins {
    id 'java'
    id 'org.springframework.boot' version '4.2.0'
}

repositories {
    mavenCentral()
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

dependencies {
    implementation platform('org.springframework.boot:spring-boot-dependencies:4.2.0')
    implementation 'org.springframework.boot:spring-boot-starter-jdbc'
    runtimeOnly 'org.postgresql:postgresql'
}
```

Put the local connection settings in `src/main/resources/application.yml`. The credentials are for the disposable lab only.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/acid_lab
    username: acid_lab
    password: acid_lab_dev
```

Put the command-line entry point in `src/main/java/com/example/acid/AcidApplication.java`. Its transaction manager uses the same `DataSource` as `JdbcTemplate`.

```java
package com.example.acid;

import java.util.Objects;
import java.util.UUID;

import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.JdbcTransactionManager;

@SpringBootApplication
public class AcidApplication {

    public static void main(String[] args) {
        SpringApplication.run(AcidApplication.class, args).close();
    }

    @Bean
    JdbcTransactionManager transactionManager(JdbcTemplate jdbc) {
        return new JdbcTransactionManager(Objects.requireNonNull(jdbc.getDataSource()));
    }

    @Bean
    CommandLineRunner transferCommand(TransferService transfers) {
        return arguments -> {
            if (arguments.length != 4) {
                throw new IllegalArgumentException("Expected request-id sender-id recipient-id amount-cents");
            }

            var outcome = transfers.transfer(
                    UUID.fromString(arguments[0]),
                    Long.parseLong(arguments[1]),
                    Long.parseLong(arguments[2]),
                    Long.parseLong(arguments[3]));
            System.out.println(outcome);
        };
    }
}
```

With a local server running and an administrator named `postgres`, create the lab database, load the schema, and run the same request twice. `psql` may prompt for the administrator’s password.

```bash
psql -h localhost -U postgres -d postgres -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE acid_lab LOGIN PASSWORD 'acid_lab_dev';
CREATE DATABASE acid_lab OWNER acid_lab;
SQL

export PGPASSWORD=acid_lab_dev
psql -h localhost -U acid_lab -d acid_lab -v ON_ERROR_STOP=1 -f db/schema.sql

gradle bootRun --args='61000000-0000-4000-8000-000000000001 1 2 3000'
gradle bootRun --args='61000000-0000-4000-8000-000000000001 1 2 3000'
```

The first run prints `APPLIED`; the second prints `ALREADY_APPLIED`. Now impose a ceiling of 7,000 cents on Account 2. It is already at the ceiling, so the constraint accepts the current state. The next transfer can debit Account 1 by 1,000 cents, but its credit would bring Account 2 to 8,000 cents. PostgreSQL rejects the credit.

```bash
psql -h localhost -U acid_lab -d acid_lab -v ON_ERROR_STOP=1 <<'SQL'
ALTER TABLE account_balance
ADD CONSTRAINT lab_recipient_cap
CHECK (account_id <> 2 OR balance_cents <= 7000); -- Force a failure at the credit.
SQL

gradle bootRun --args='61000000-0000-4000-8000-000000000002 1 2 1000'
```

The last command should fail. Run the verification separately after it exits:

```bash
psql -h localhost -U acid_lab -d acid_lab -v ON_ERROR_STOP=1 <<'SQL'
SELECT account_id, balance_cents FROM account_balance ORDER BY account_id;
SELECT request_id, amount_cents FROM transfer_request ORDER BY request_id;
ALTER TABLE account_balance DROP CONSTRAINT lab_recipient_cap;
SQL
```

Both balances should still be 7,000 cents. The receipt table should contain only the first ID, with an amount of 3,000 cents. Those are the facts the customer needs: the first transfer happened once, and the second did not happen at all.

**Key points**
- Test a failure after an earlier write has succeeded, not only rejection before any write.
- Verify persisted balances and receipts together; an exception alone does not prove rollback.
- Reuse the same request ID when a caller cannot tell whether the first attempt committed.
