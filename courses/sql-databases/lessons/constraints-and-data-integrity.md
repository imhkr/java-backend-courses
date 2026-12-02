# Constraints and Data Integrity

At 9:00, two requests try to register the address `reader@example.com` for the same customer account. Each request asks PostgreSQL whether the address is already registered. Both see an empty result. Both insert a row, and both return success.

By noon, billing sends two copies of a receipt. The Java check looked correct when one request ran at a time. It failed because the check and the insert were separate operations: neither request could see the other request’s unfinished work.

The fix is to give PostgreSQL a rule: within an account, an email address can appear only once. Now the second insert waits for the first. If the first commits, making its changes permanent, the second fails. If the first rolls back, discarding its changes, the second can proceed.

The Java service still decides what message the caller sees. PostgreSQL decides whether the write is allowed, no matter whether it comes from that service, an import job, or an engineer running SQL.

**A table constraint declares a data rule. An enforced constraint prevents violations on the writes it checks from committing. Adding a constraint as `NOT VALID` enforces it on applicable writes without certifying existing rows.**

## Put the Rule Next to the Data

Start with a sentence you can test: “Each contact belongs to an existing account, and an account may register an email address only once.” That sentence contains two distinct rules. The first compares a contact with a row in another table. The second compares a contact with other contacts in the same table.

A **primary key** identifies one row. Its values are unique and cannot be `NULL`, the SQL marker for a missing or unknown value. A **unique constraint** prevents duplicate values in a column or group of columns. A **foreign key** requires a matching referenced key when all referencing columns are non-null under the default `MATCH SIMPLE` rule. Use `NOT NULL` separately when a value is required. `NOT NULL` requires a value, while a `CHECK` constraint evaluates a Boolean expression against the row being written.

```mermaid
flowchart TD
    A["Java service"] --> C["PostgreSQL"]
    B["Import job"] --> C
    C --> D["Contact rules"]
    D --> E["Write can proceed"]
    D --> F["Write is rejected"]
```
1. The **Java service** submits an insert to **PostgreSQL** when a caller registers a contact.
2. The **Import job** also writes to **PostgreSQL**, without calling the Java service or running its validation.
3. **PostgreSQL** applies the same **Contact rules** to both writers.
4. If the rules pass, the **Write can proceed**. It still needs a successful commit to become permanent.
5. If a rule fails, the **Write is rejected**. Neither writer can make an invalid contact permanent by skipping the application check.

Here is the schema for the examples. A **schema** is a namespace for database objects; `billing.contact` is the `contact` table in the `billing` schema. An **identity column** obtains values from a database-managed sequence, which allocates numbers without requiring callers to coordinate.

```sql
CREATE SCHEMA billing;

CREATE TABLE billing.account (
    account_id bigint GENERATED ALWAYS AS IDENTITY,
    account_name text NOT NULL,
    CONSTRAINT account_pk PRIMARY KEY (account_id)
);

CREATE TABLE billing.contact (
    contact_id bigint GENERATED ALWAYS AS IDENTITY,
    account_id bigint NOT NULL,
    email text NOT NULL,
    monthly_limit_cents bigint NOT NULL,
    CONSTRAINT contact_pk PRIMARY KEY (contact_id),
    CONSTRAINT contact_account_fk FOREIGN KEY (account_id)
        REFERENCES billing.account (account_id),
    CONSTRAINT contact_account_email_uk UNIQUE (account_id, email),
    CONSTRAINT contact_email_nonblank_ck CHECK (btrim(email) <> ''),
    CONSTRAINT contact_monthly_limit_ck CHECK (monthly_limit_cents >= 0)
);
```

`contact_id` gives each contact a stable identifier even if the email address changes. The pair `(account_id, email)` expresses a separate business rule: two accounts may use the same address, but one account may not register that exact address twice. Using `UNIQUE (email)` would enforce a different rule and reject legitimate writes.

Decide what “same address” means before building the schema. This example neither trims nor folds case for uniqueness. The `btrim` expression rejects empty strings and strings made only of spaces; it does not change what is stored, and it is not an email validator. If the product needs a canonical address, define the normalization policy explicitly and make the database enforce uniqueness on the representation that policy uses.

`NOT NULL` also matters alongside `CHECK`. SQL has three truth values: true, false, and unknown. A `CHECK` rejects false, but accepts true or unknown. Without `NOT NULL`, `monthly_limit_cents >= 0` would accept `NULL` because the comparison is unknown. A default would not close that gap: it supplies a value when an insert omits the column or asks for `DEFAULT`, not when it explicitly supplies `NULL`.

**Key points**
- A primary key identifies a row; a separate unique constraint can enforce a business rule.
- Define the scope and equality rules for uniqueness before choosing its columns.
- Pair a `CHECK` with `NOT NULL` when the value is required.

## Write Once and Handle the Result

A **transaction** is a unit of work that commits as a whole or rolls back. For one insert, JDBC’s default auto-commit mode gives that statement its own transaction. This example uses JDBC directly so you can see exactly where PostgreSQL accepts or rejects the write.

Start with one account in a scratch database. The statement returns the generated ID; use that value in the examples instead of assuming the sequence starts at a particular number.

```sql
INSERT INTO billing.account (account_name)
VALUES ('Northwind Books')
RETURNING account_id;
```

The tempting design is to query for an existing row and insert only when the query returns none. In the following example, `:account_id` is a `psql` variable set to the returned ID. Run the `SELECT` in two sessions before running either `INSERT`.

```sql
BEGIN;

SELECT contact_id
FROM billing.contact
WHERE account_id = :account_id
  AND email = 'reader@example.com';

-- An empty result does not reserve this key.
INSERT INTO billing.contact (account_id, email, monthly_limit_cents)
VALUES (:account_id, 'reader@example.com', 5000);

COMMIT;
```

Without the unique constraint, both inserts could commit. With it, the check adds a database round trip but does not remove the need to handle a rejected insert. The simpler design is to submit the insert and handle the result.

```mermaid
flowchart TD
    A["Registration request"] --> B["Insert contact"]
    B --> C{"Insert result"}
    C -->|"Row returned"| D["Return contact ID"]
    C -->|"Target duplicate"| E["Report already registered"]
    C -->|"Other failure"| F["Propagate database error"]
```
1. The **Registration request** carries an account ID, an email address, and a monthly limit.
2. **Insert contact** submits those values in one parameterized SQL statement. It does not perform a preliminary lookup.
3. **Insert result** distinguishes a successful statement from a database error.
4. On **Row returned**, **Return contact ID** gives the caller the identifier PostgreSQL allocated.
5. On **Target duplicate**, **Report already registered** returns a result specific to `contact_account_email_uk`.
6. On **Other failure**, **Propagate database error** preserves information about failures that are not “already registered.”

A **SQLSTATE** is a five-character error code carried by a database error. PostgreSQL uses `23505` for unique violations, `23503` for foreign key violations, `23502` for not-null violations, and `23514` for check violations. The code identifies the kind of failure, not the rule. A service that maps every `23505` to “email already registered” could hide a primary-key collision or a failure from another unique constraint added later.

The repository uses the PostgreSQL JDBC driver, `org.postgresql:postgresql`, for the constraint name in the server’s structured error fields. It does not parse the error message. A constraint name becomes part of the contract between this Java code and the schema: coordinate a rename with the application.

```java
package com.example.contacts;

import java.sql.SQLException;
import java.util.Objects;
import javax.sql.DataSource;

import org.postgresql.util.PSQLException;

public final class ContactRepository {

    private final DataSource dataSource;

    public ContactRepository(DataSource dataSource) {
        this.dataSource = Objects.requireNonNull(dataSource);
    }

    public Registration register(long accountId, String email, long monthlyLimitCents)
            throws SQLException {
        String sql = """
                INSERT INTO billing.contact (account_id, email, monthly_limit_cents)
                VALUES (?, ?, ?)
                RETURNING contact_id
                """;

        try (var connection = dataSource.getConnection()) {
            if (!connection.getAutoCommit()) {
                throw new SQLException("Contact registration requires auto-commit");
            }

            try (var statement = connection.prepareStatement(sql)) {
                statement.setLong(1, accountId);
                statement.setString(2, email);
                statement.setLong(3, monthlyLimitCents);

                try (var rows = statement.executeQuery()) {
                    if (!rows.next()) {
                        throw new SQLException("Contact insert returned no ID");
                    }
                    return new Created(rows.getLong("contact_id"));
                }
            } catch (PSQLException failure) {
                var detail = failure.getServerErrorMessage();
                if ("23505".equals(failure.getSQLState())
                        && detail != null
                        && "billing".equals(detail.getSchema())
                        && "contact".equals(detail.getTable())
                        && "contact_account_email_uk".equals(detail.getConstraint())) {
                    return new AlreadyRegistered();
                }
                throw failure;
            }
        }
    }

    public sealed interface Registration permits Created, AlreadyRegistered {}

    public record Created(long contactId) implements Registration {}

    public record AlreadyRegistered() implements Registration {}
}
```

`javax.sql.DataSource` is part of Java SE, not a legacy Java EE type. The repository expects a standalone connection in auto-commit mode. If registration must commit with another write, such as adding an audit record, the caller must own the transaction. In an explicit PostgreSQL transaction, catching a statement error in Java does not clear the failed transaction state. Roll back the transaction, or roll back to a **savepoint**, a marker set before the statement that lets you undo only the work after it.

**Key points**
- A lookup before an insert cannot reserve a unique key.
- Match SQLSTATE and the specific constraint before translating a failure.
- Keep transaction ownership explicit; catching an exception is not a rollback.

## Under the Hood

When you execute `CREATE TABLE`, PostgreSQL records the table, columns, and constraints in its **system catalogs**, tables that describe database objects. For a primary key or unique constraint like the ones here, it also creates a unique B-tree index. A **B-tree index** is an ordered structure that lets PostgreSQL locate entries for a key without scanning the table. The index for `contact_account_email_uk` orders entries by account ID and then by email. PostgreSQL builds these objects when it executes the schema DDL, whether a separate migration runs it or the Java application runs it during startup.

A foreign key uses a different mechanism. PostgreSQL installs internal **constraint triggers**, routines that PostgreSQL calls on relevant changes to the referencing and referenced tables. `contact_account_fk` references the primary key on `account`. The existing primary-key index supports parent lookups; when PostgreSQL plans a lookup query, it can choose another access path. PostgreSQL does not create an index on `contact.account_id` just because the foreign key exists. In this schema, the unique index on `(account_id, email)` already starts with `account_id`, so it can also support looking up an account’s contacts.

Here is the write path when two sessions insert the same address and session A commits first. A **backend** is the PostgreSQL server process serving a connection. The **heap** is the table storage that holds row versions; a **row version** is the stored form of a row created by a write. The index points to those versions. It cannot decide whether an entry conflicts without considering the state of the transaction that wrote it.

```mermaid
sequenceDiagram
    participant A as Client A
    participant P as Backend A
    participant I as Unique index
    participant Q as Backend B
    participant B as Client B
    A->>P: Insert contact
    P->>I: Insert key
    I-->>P: Key accepted
    P-->>A: Return contact ID
    B->>Q: Insert same contact
    Q->>I: Probe same key
    I-->>Q: Find unfinished writer
    A->>P: Commit
    P-->>A: Commit succeeds
    Q->>I: Recheck same key
    I-->>Q: Find committed conflict
    Q-->>B: Reject with 23505
```
1. **Client A** sends `INSERT` to **Backend A** inside an explicit transaction. An explicit transaction lets the example pause after the insert and before commit.
2. **Backend A** prepares the row, checks the immediate row rules, writes a heap row version, then asks the **Unique index** shown here to insert the `(account_id, email)` key.
3. The **Unique index** accepts the key because it finds no conflicting row. This is not a commit. PostgreSQL also processes the other indexes and checks the immediate foreign key before completing the statement.
4. **Backend A** returns the contact ID to **Client A**. Receiving `RETURNING` data inside an explicit transaction does not mean the transaction is permanent.
5. **Client B** sends the same contact to **Backend B**, which prepares and writes its candidate row version.
6. **Backend B** reaches the **Unique index** and probes the same composite key as part of trying to insert its own entry.
7. The **Unique index** finds an entry tied to an unfinished transaction. **Backend B** waits for **Backend A**’s transaction to finish; the index is not a separate process.
8. **Client A** sends `COMMIT` to **Backend A**, ending the transaction that owns the candidate conflict.
9. **Backend A** reports a successful commit to **Client A**. Transaction completion lets **Backend B** resume; it does not depend on **Client A** receiving the reply first.
10. **Backend B** rechecks the key in the **Unique index** because the result depends on whether the earlier transaction committed or rolled back.
11. The **Unique index** finds a committed conflicting row. If **Client A** had rolled back instead, that row would not block the new key.
12. **Backend B** returns SQLSTATE `23505` to **Client B**. The rejected candidate cannot become a committed contact.

The important distinction is between an ordinary `SELECT` and a uniqueness check. Under `READ COMMITTED`, PostgreSQL’s default isolation level, a plain `SELECT` sees rows committed before that query began, plus its transaction’s own changes. The unique index cannot use that read rule to decide whether a write is safe: ignoring an unfinished writer would allow two transactions to claim the same key. It inspects the conflicting row version and waits for the outcome instead.

The foreign key closes a similar race. Checking that an account exists is not enough if another connection can delete it before the contact commits. On contact insertion, PostgreSQL looks up the referenced account and takes a **key-share row lock**, which prevents a concurrent transaction from deleting that row or changing its key while the contact transaction is open. On a parent delete, the foreign key check looks for referencing contacts. The default action, `NO ACTION`, rejects the delete if a referencing contact has no matching parent key when the constraint is checked.

### See It Yourself

Open three `psql` sessions connected to the same scratch database. In the first two, set `account_id` to the ID returned when you seeded the account. Run this script through the insert in session A. Leave that transaction open, then run the same script in session B. Use an address that does not already exist for the account.

```sql
SELECT pg_backend_pid();

BEGIN;

INSERT INTO billing.contact (account_id, email, monthly_limit_cents)
VALUES (:account_id, 'race-demo@example.com', 5000)
RETURNING contact_id;
```

The call to `pg_backend_pid()` gives you the server process ID before the second session blocks. In session C, set `writer_b_pid` to session B’s process ID and inspect its wait.

```sql
SELECT pid, wait_event_type, wait_event,
       pg_blocking_pids(pid) AS blocking_pids
FROM pg_stat_activity
WHERE pid = :writer_b_pid;
```

While B waits on A’s transaction, expect a lock wait on `transactionid` and A’s process ID in `blocking_pids`. Commit session A and watch B receive the unique violation. In `psql`, run `\errverbose` in B to inspect the most recent server error, then run `ROLLBACK` to clear the failed transaction. Repeat with a fresh address and roll back A instead; B can now finish its insert and commit.

**Key points**
- PostgreSQL builds constraint metadata, supporting indexes, and foreign key triggers when you install the schema.
- A unique index checks unfinished writes that an ordinary query cannot see.
- Foreign key checks protect the referenced key from concurrent deletion or change.

## Change Constraints Without Surprising Production

A **migration** is a controlled change to the database schema. Adding a constraint to an empty table is easy. Adding one to a busy table means deciding when to check old rows, what to do with violations, and how long other work can wait for database locks.

Suppose a legacy version of `billing.contact` has `monthly_limit_cents NOT NULL` but lacks the nonnegative check. You want to stop new negative values today without scanning every existing contact while holding the lock used to add the constraint.

```mermaid
flowchart TD
    A["Legacy contact table"] --> B["Add check as NOT VALID"]
    B --> C["Enforce new writes"]
    C --> D["Find and repair old rows"]
    D --> E["Validate constraint"]
    E --> F["All rows verified"]
```
1. The **Legacy contact table** already has rows, some of which may have a negative monthly limit.
2. **Add check as NOT VALID** installs the rule without scanning old rows in that statement. Commit this step so it does not hold its lock through the cleanup.
3. **Enforce new writes** means new and updated rows must satisfy the check. An update to an old invalid row must fix the violation even if the original intent was to change a different field.
4. **Find and repair old rows** identifies stored violations and corrects them according to the business rule, rather than silently substituting a value.
5. **Validate constraint** scans existing rows to confirm they satisfy the rule. If any violations remain, validation fails and the installed check still applies to subsequent writes.
6. **All rows verified** means PostgreSQL has checked the old data as well as enforcing the rule for new writes.

The direct command is fine for a small table or a maintenance window. The mistake is assuming it is harmless on a hot table.

```sql
-- The direct command scans existing rows while holding ACCESS EXCLUSIVE.
ALTER TABLE billing.contact
    ADD CONSTRAINT contact_monthly_limit_ck
    CHECK (monthly_limit_cents >= 0);
```

For the staged version, run the following instead. These are alternate migration paths for a legacy schema, not commands to append to the earlier `CREATE TABLE` script.

```sql
BEGIN;
SET LOCAL lock_timeout = '2s';

ALTER TABLE billing.contact
    ADD CONSTRAINT contact_monthly_limit_ck
    CHECK (monthly_limit_cents >= 0) NOT VALID; -- Skip the old-row scan here.

COMMIT;
```

`lock_timeout` limits how long a statement waits to acquire a lock; it does not limit the time spent scanning after the lock is acquired. Even this shorter change needs an exclusive table lock. If a long transaction already holds a conflicting lock, the migration can wait and other work can queue behind it. Use the timeout as an explicit decision to stop waiting, then inspect the blocker before retrying.

```sql
SELECT contact_id, monthly_limit_cents
FROM billing.contact
WHERE monthly_limit_cents < 0
ORDER BY contact_id;

-- After reconciling the offending values, run this separately.
ALTER TABLE billing.contact
    VALIDATE CONSTRAINT contact_monthly_limit_ck;
```

Validation takes a weaker table lock that permits ordinary inserts, updates, and deletes. It still reads the table and consumes resources. Run it where the extra reads will not crowd out production traffic. If negative limits came from a bad import, reconcile them against the import source; changing every negative value to zero could turn a data repair into an unauthorized billing change.

`NOT VALID` works for `CHECK` and foreign key constraints in this migration pattern, not for `UNIQUE`. For an ordinary unique constraint on a busy table, first reconcile duplicates. Then build a unique index with `CREATE UNIQUE INDEX CONCURRENTLY` outside an explicit transaction block and attach the completed index with `ALTER TABLE ... ADD CONSTRAINT ... UNIQUE USING INDEX`. The build can still fail if a writer introduces a duplicate, and a failed concurrent build can leave an invalid index that needs cleanup. Attaching the index also needs a table lock, even though it avoids building the index during that step.

Under load, the cost is not just migration time. Every maintained index adds write work and storage. Every transaction that keeps a popular key uncommitted makes competing writers wait. In a Java service, those waits tie up database connections and can fill the connection pool, the service’s reusable set of database connections. Keep write transactions short and avoid network calls while they are open. Do not blindly retry a confirmed duplicate: the same insert will continue to conflict as long as the conflicting key remains.

**Key points**
- Separate enforcement for new writes from validation of old rows where PostgreSQL supports it.
- Set a lock-wait budget and commit the installation before repairing or validating data.
- Short transactions reduce constraint waits; adding connections does not remove contention on the same key.

## What Constraints Are NOT

```mermaid
flowchart TD
    A["Proposed rule"] --> B["Input experience"]
    A --> C["Shared data rule"]
    A --> D["Repeated request"]
    B --> E["Application feedback"]
    C --> F["Database enforcement"]
    D --> G["Idempotency protocol"]
```
1. Start with a **Proposed rule** and ask what kind of failure it must prevent.
2. If the concern is **Input experience**, use **Application feedback** so a caller can correct a bad value without waiting for a database error.
3. If it is a **Shared data rule**, use **Database enforcement** so direct SQL and every application follow the same rule.
4. If it is a **Repeated request**, use an **Idempotency protocol**: identify repeat attempts at the same operation and define which result to return.

### Not a Substitute for Application Validation

Validate an obviously blank email before trying to save it so you can give a useful field-level error. Keep the database check too: the importer is free to bypass the Java service. Conversely, a database check for nonblank text cannot tell you whether the user owns a mailbox. That requires an application workflow, not a longer SQL expression. Avoid returning raw database error details to callers; a duplicate error can contain the conflicting key value.

### Not a General Cross-Row Rule Engine

`CHECK` is for a condition on the row being written. “The limit is nonnegative” fits. “An account may have at most five contacts” does not: inserting another row would not cause PostgreSQL to reevaluate a check on every existing contact. Hiding a query in a function called by a `CHECK` does not fix that, and concurrent inserts can still race.

If the product really needs a five-contact cap, one possible design is to serialize contact additions for each account: lock the account row, count its contacts in a subsequent statement, and insert in the same transaction. Under `READ COMMITTED`, the count after gaining the lock can see the preceding writer’s committed changes. This works only if every path that can add a contact or move one into that account follows the protocol. It costs concurrency for a busy account, so don’t introduce it for a rule the unique constraint already expresses.

### Not an Idempotency Protocol

**Idempotency** means repeating the same operation has no additional effect. An idempotent API can also promise to return the original result when a caller retries after losing the response. The email constraint stops a second contact from appearing, but it cannot tell whether a duplicate is a retry of the same request or a new request with a different limit.

If callers need safe retry semantics, use a request identifier scoped to the caller or account. Record the identifier, the request data needed to detect mismatches, and the result with the write. A unique constraint can prevent reuse of the identifier by competing transactions, but your protocol decides whether to replay a previous result or reject a request that reused the identifier with different data.

**Key points**
- Use application validation for fast feedback and constraints for rules every writer must follow.
- Use `CHECK` for row-local conditions, not for a query over changing rows.
- A duplicate key proves a conflict, not that two requests mean the same thing.

## Putting It All Together

For contact registration, the database owns four decisions: whether the account exists, whether the exact address is already registered for that account, whether the address is non-null and contains at least one character other than an ordinary space, and whether the monthly limit is present and nonnegative. The Java service owns the caller-facing outcome. Separating those decisions lets you improve error messages without weakening what the database guarantees.

```mermaid
flowchart TD
    A["Contact registration"] --> B["Local validation"]
    B -->|"Invalid input"| C["Field error"]
    B -->|"Valid input"| D["Submit insert"]
    D --> E{"Database write outcome"}
    E -->|"Accepted and committed"| F["Created contact"]
    E -->|"Email key conflict"| G["Already registered"]
    E -->|"Other failure"| H["Handle actual failure"]
```
1. **Contact registration** starts with an account ID, an email address, and a monthly limit in cents.
2. **Local validation** checks rules that need only those values. It does not ask the database to predict whether a key is available.
3. On **Invalid input**, return a **Field error** without attempting the write.
4. On **Valid input**, **Submit insert** calls the repository with bound SQL parameters.
5. The **Database write outcome** includes submission and commit. If PostgreSQL executes the insert, its constraints check for conflicts and verify the account reference.
6. On **Accepted and committed**, **Created contact** includes the generated contact ID.
7. On **Email key conflict**, **Already registered** reports the named business rule that rejected the write.
8. On **Other failure**, **Handle actual failure** preserves distinctions such as a missing account or an unavailable database. Neither should be reported as a duplicate.

Verify the design against PostgreSQL, not only with a mocked repository. A useful integration test is to register the same address twice for one account and once for another. Expect the first and third writes to create contacts and the second to report a conflict. Verify that direct writes with a missing account or a negative limit fail too; those tests prove the schema protects the data even without application validation.

For a concurrency test, use two independent writer connections. Leave the first transaction open after its insert and start the second insert on another thread. From a third connection, poll `pg_blocking_pids` with a deadline until the first writer is shown blocking the second. Only then commit the first transaction and verify that the second fails with `23505`. Repeat with a fresh key, observe the same wait, then roll back the first transaction and verify that the second can finish and commit.

Finally, check what you deployed. The following query reads `pg_constraint`, PostgreSQL’s catalog of constraints, and asks `pg_get_constraintdef` to show the definition. `convalidated` distinguishes a staged check or foreign key from one whose existing data has been validated. Column metadata in `pg_attribute` provides a separate way to verify required columns.

```sql
SELECT conname, convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'billing.contact'::regclass
ORDER BY conname;

SELECT attname, attnotnull
FROM pg_attribute
WHERE attrelid = 'billing.contact'::regclass
  AND attnum > 0
  AND NOT attisdropped
ORDER BY attnum;
```

If a new import runs tomorrow, it can use a different Java class or no Java at all. It still cannot create the duplicate that started this lesson. That is the test of putting a rule in the right place: adding another writer does not invalidate it.

**Key points**
- Write business rules as precise sentences, then enforce the ones PostgreSQL can own.
- Test both the final data and the outcome when transactions compete.
- Verify deployed definitions and validation state after a migration.
