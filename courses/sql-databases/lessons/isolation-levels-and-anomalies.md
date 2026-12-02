# Isolation Levels and Anomalies

At 09:00, Maya and Leo are the only two engineers on call for shift 42. Your staffing service lets either one step off, provided at least one engineer remains.

They click **Step off** at the same time. Each request opens a transaction, a group of database operations that commits as a unit. Both requests count two engineers. Maya’s request marks Maya off call, Leo’s request marks Leo off call, and both transactions commit.

At 09:01, no one is on call. Neither request overwrote the other’s row. If you ran the requests one after the other, the second would count only one engineer and refuse. The bug is in what the two transactions were allowed to do together.

In the corrected service, PostgreSQL rejects one attempt. The service starts a new transaction and counts again. This time it sees one engineer and refuses the second removal. The same business check now protects the rule under concurrent requests.

**An isolation level is a transaction setting that controls which concurrent changes its statements can observe and which combinations of concurrent work the database allows to commit.**

## What a Transaction Can See

A **snapshot** is the database’s view of which row versions a statement or transaction can see. It is not a copy of the table. PostgreSQL keeps different versions of a row when it changes, so a reader can continue to see an earlier version while someone else commits a newer one.

At PostgreSQL’s default level, `READ COMMITTED`, each ordinary `SELECT` gets a new snapshot. At `REPEATABLE READ` and `SERIALIZABLE`, ordinary reads use a snapshot established by the first statement that needs one. A transaction also sees its own earlier writes. The difference below is about changes made by *another* transaction.

```mermaid
flowchart TD
    A["Read shift 42"] --> B["Another transaction commits a change"]
    B --> C["Read Committed takes a new snapshot"]
    B --> D["Repeatable Read or Serializable keeps the snapshot"]
    C --> E["Second read can see the change"]
    D --> F["Second read does not see the change"]
```

1. **Read shift 42** uses the first snapshot to determine who is on call.
2. **Another transaction commits a change** makes that change available to new snapshots, but does not change an existing snapshot.
3. **Read Committed takes a new snapshot** for the second `SELECT`, so **Second read can see the change**. The new snapshot includes the other transaction’s commit.
4. **Repeatable Read or Serializable keeps the snapshot**, so **Second read does not see the change** if it completes. Both reads use the earlier view of other transactions’ work.

An **anomaly** is a result that violates a particular expectation about concurrent work. The first three familiar anomalies describe what a transaction reads:

- A **dirty read** sees another transaction’s uncommitted change. Maya appears off call, but her transaction might roll back, which means it discards the change.
- A **nonrepeatable read** gets a different version of the same row. Your first query sees Maya on call, another transaction commits her removal, and your second query sees her off call.
- A **phantom read** gets a different set of rows for the same condition. Another transaction adds Inez to shift 42, and a repeated query now includes her. That condition, such as `shift_id = 42 AND on_call`, is called a **predicate**.

A **serialization anomaly** is broader. The combined result cannot be explained by any ordering in which the committed transactions ran one at a time. **Serializability** is the guarantee that such an ordering exists. It does not mean the database actually runs requests one at a time or orders them by when they arrived.

| PostgreSQL isolation level | Dirty read | Nonrepeatable read | Phantom read | Serialization anomaly |
|---|---|---|---|---|
| `READ UNCOMMITTED` | No | Possible | Possible | Possible |
| `READ COMMITTED` | No | Possible | Possible | Possible |
| `REPEATABLE READ` | No | No | No | Possible |
| `SERIALIZABLE` | No | No | No | No for successfully committed serializable transactions |

This is PostgreSQL’s behavior, not a portable comparison across database engines. PostgreSQL treats `READ UNCOMMITTED` as `READ COMMITTED`. Its `REPEATABLE READ` also prevents phantoms for ordinary reads of other transactions’ changes, even though the SQL standard allows phantoms at that level. A stable set of rows still does not guarantee that a decision based on that set is safe to commit.

**Key points**
- `READ COMMITTED` gives each ordinary `SELECT` a fresh snapshot.
- PostgreSQL’s `REPEATABLE READ` gives you stable reads, not serializable decisions.
- `SERIALIZABLE` protects the combined outcome of successfully committed serializable transactions.

## Reproduce Write Skew

**Write skew** occurs when concurrent transactions read overlapping data, then change different rows in ways that together break a rule. Each removal in shift 42 is valid by itself. Neither is valid after the other, yet each transaction makes its decision without seeing the other’s removal.

```mermaid
flowchart TD
    A["Maya counts two"] --> B["Leo counts two"]
    B --> C["Maya marks Maya off call"]
    C --> D["Leo marks Leo off call"]
    D --> E["Both transactions commit"]
    E --> F["Nobody is on call"]
```

1. **Maya counts two** before either request changes a row. Her transaction decides there is enough coverage to remove one engineer.
2. **Leo counts two** before either request writes. His transaction independently makes the same decision.
3. **Maya marks Maya off call**, changing only Maya’s row.
4. **Leo marks Leo off call**, changing only Leo’s row. There is no competing write to either row.
5. **Both transactions commit** at `REPEATABLE READ` in this exercise. The resulting state is **Nobody is on call**, which neither serial ordering of the two requests could produce.

Create the table once in a scratch database. The primary key makes each engineer’s assignment unique within a shift. It does not enforce the rule about how many engineers must stay on call.

```sql
CREATE TABLE shift_assignment (
    shift_id bigint NOT NULL,
    engineer text NOT NULL,
    on_call boolean NOT NULL DEFAULT true,
    PRIMARY KEY (shift_id, engineer)
);

INSERT INTO shift_assignment (shift_id, engineer)
VALUES (42, 'maya'), (42, 'leo');
```

Open two `psql` sessions connected to the same database. Run the numbered statements in order, switching sessions as indicated. Do not paste each block as a unit: both counts must finish before either update runs.

Session A, Maya’s request:

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ; -- A stable snapshot is not enough.

SELECT count(*) FROM shift_assignment WHERE shift_id = 42 AND on_call; -- Step 1: 2

UPDATE shift_assignment
SET on_call = false
WHERE shift_id = 42 AND engineer = 'maya' AND on_call; -- Step 3

COMMIT; -- Step 5
```

Session B, Leo’s request:

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ;

SELECT count(*) FROM shift_assignment WHERE shift_id = 42 AND on_call; -- Step 2: 2

UPDATE shift_assignment
SET on_call = false
WHERE shift_id = 42 AND engineer = 'leo' AND on_call; -- Step 4

COMMIT; -- Step 6
```

Start each transaction before its numbered statements. The `UPDATE` in each block represents the application’s decision to proceed only because its count was greater than one. After both commits, the count is zero. Rerunning the check inside either original transaction would not have fixed the design: that transaction could see its own removal but not the other transaction’s concurrent removal.

Now restore the data in an idle session and let the reset commit. Then repeat the same interleaving, replacing the `BEGIN` in **both** sessions with the one shown below.

```sql
UPDATE shift_assignment SET on_call = true WHERE shift_id = 42; -- Reset once.

BEGIN ISOLATION LEVEL SERIALIZABLE; -- Use in both replay sessions.
```

Both transactions can still read two. What changes is the outcome: PostgreSQL cannot let both commit. One attempt fails with SQLSTATE `40001`, the database error code for a serialization failure. The application should not depend on which attempt fails or on whether the error comes from a statement or from `COMMIT`. When the failed request starts over after the other has committed, it counts one engineer and declines the removal.

**Key points**
- Write skew does not require two transactions to write the same row.
- The unsafe ordering is two reads followed by two writes based on those reads.
- `SERIALIZABLE` detects an unsafe combination; the application must handle the failed attempt.

## Under the Hood

JDBC is Java’s database interface. In the Java implementation below, application startup constructs the service and gives it a `DataSource`, the Java SE interface for obtaining connections. It does not create a transaction or snapshot for a future request. At request time, each attempt borrows a connection, sets its isolation level, and uses that connection for the count, update, and commit.

A PostgreSQL **backend** is the server process that handles a connection. Maya and Leo use separate connections, so their work can overlap in separate backends. The Java thread making an ordinary JDBC call waits for the reply; the backend executes the SQL. The database, not the Java service or the connection pool, makes the visibility and commit decisions.

PostgreSQL implements `SERIALIZABLE` using **Serializable Snapshot Isolation**, or **SSI**: it keeps a stable snapshot and tracks conflicts that could make the combined execution impossible to serialize. This trace follows one attempt that gets through its count. The other attempt runs concurrently and supplies the conflicting reads and writes.

```mermaid
sequenceDiagram
    participant App as Java
    participant Pg as Backend
    participant Snap as Snapshot manager
    participant Ssi as SSI
    App->>Pg: SELECT count
    Pg->>Snap: GetTransactionSnapshot
    Snap->>Ssi: Get serializable snapshot
    Ssi-->>Snap: Return serializable snapshot
    Snap-->>Pg: Return transaction snapshot
    Pg->>Ssi: Track reads during scan
    Pg-->>App: Return count
    opt Count exceeds one
        App->>Pg: UPDATE shift_assignment
        Pg->>Ssi: Check write conflicts
        Pg-->>App: Return update count or error
    end
    opt No statement failed
        App->>Pg: COMMIT
        Pg->>Ssi: Check commit safety
        Pg-->>App: Confirm commit or send 40001 if SSI rejects the attempt
    end
```

1. **Java** sends `SELECT count` to **Backend** as the first data statement. Choosing the isolation level did not itself take the data snapshot.
2. **Backend** calls `GetTransactionSnapshot` to obtain a snapshot from **Snapshot manager**. At `READ COMMITTED`, a later statement gets a fresh one. This transaction is `SERIALIZABLE`, so it takes the transaction-wide path.
3. **Snapshot manager** calls `GetSerializableTransactionSnapshot` to ask **SSI** for a serializable snapshot. **SSI** establishes the transaction’s tracking state and returns the snapshot. **Snapshot manager** keeps it for the transaction and returns it to **Backend**.
4. **Backend** checks which row versions are visible and asks **SSI** to track reads during the scan. A snapshot carries transaction-ID bounds and information about transactions still in progress; it does not carry the rows. A heap visibility check, implemented by `HeapTupleSatisfiesMVCC`, uses snapshot and row-version information to decide which version the query can count.
5. **Backend** returns the count to **Java**. The result is valid for the snapshot. It is not a promise that the business decision based on it can commit.
6. If the count exceeds one, **Java** sends `UPDATE shift_assignment`. While executing the write, **Backend** checks for conflicts against tracked reads, through checks such as `CheckForSerializableConflictIn`. **Backend** returns the update count if the statement succeeds, or an error if it cannot proceed.
7. **Java** sends `COMMIT` if no statement failed, including when it skipped the update. **Backend** asks **SSI** to check commit safety; the pre-commit check runs in `PreCommit_CheckForSerializationFailure`.
8. **Backend** confirms commit if the attempt succeeds or returns `40001` if the commit check rejects it. A conflict can also cause a statement to fail earlier, in which case the client does not proceed to `COMMIT`.

The conflict is not “Maya and Leo both wrote here.” Maya’s transaction read Leo as on call, then Leo’s transaction changed that fact. To preserve what Maya read, her transaction would need to come **before** Leo’s in a serial ordering. Leo likewise read Maya as on call before Maya changed her row, so preserving Leo’s read would require **Leo before Maya**. No ordering satisfies both directions.

SSI tracks these read-before-write relationships in shared server state. PostgreSQL’s read footprints can cover a tuple, meaning a stored row version, a storage page containing many tuples, or a whole relation such as a table. The footprint depends on how the query accesses the data. A read that returns no rows can still matter: a later insert might have changed its answer. PostgreSQL checks for patterns that could lead to a nonserializable outcome rather than searching for an exact serial ordering at every commit. Coarse footprints and overlapping work can therefore lead to conservative aborts.

These footprints appear as `SIReadLock` entries. Despite the name, they do not make a writer wait; they help PostgreSQL detect conflicts. A normal write lock still can make another writer wait. SSI may also keep read footprints after commit until overlapping transactions are no longer relevant. This is one reason the duration of an attempt matters even when its SQL runs quickly.

### See It Yourself

Replay the `SERIALIZABLE` exercise. After both counts and before either update, use a third `psql` session to query the database’s view of active lock entries. Filter to the current database so relation names are resolved in the right place.

```sql
SELECT pid, locktype, relation::regclass AS relation, page, tuple, mode
FROM pg_locks
WHERE mode = 'SIReadLock'
  AND database = (
      SELECT oid FROM pg_database WHERE datname = current_database()
  )
ORDER BY pid, locktype, relation, page, tuple;
```

Look at the backend process IDs and the granularity of the entries. A relation-level entry has no page or tuple number. The exact footprint is not the lesson; the fact that PostgreSQL recorded the read without blocking the other session’s write is. In each writer’s `psql` session, enable verbose errors before resuming the exercise so you can see the SQLSTATE on the failed attempt.

```text
\set VERBOSITY verbose
```

**Key points**
- The backend establishes the snapshot at execution time, not at service construction.
- PostgreSQL combines snapshot visibility with SSI conflict tracking at `SERIALIZABLE`.
- `SIReadLock` records a read footprint; it does not block writes.
- A serialization failure can reach JDBC from a statement or from `commit()`.

## Retry the Whole Decision in Java

The retry boundary must contain everything that depended on the failed snapshot. Retrying only the `UPDATE` would reuse the decision that there were two people on call. The next attempt must open a new transaction, count again, and make a new decision. It also needs to handle a failure at commit, after both SQL calls returned normally.

```mermaid
flowchart TD
    A["Open a new transaction"] --> B["Read decide write and commit"]
    B --> C["Return the committed decision"]
    B --> D["Catch SQLSTATE 40001"]
    B --> E["Propagate another failure"]
    D --> F["Attempt rollback"]
    F -->|"Rollback fails"| J["Close and propagate 40001 with rollback failure suppressed"]
    F -->|"Rollback succeeds"| G{"Attempts left?"}
    G -->|"Yes"| K["Close the connection"]
    K -->|"Close succeeds"| H["Wait a random short delay"]
    K -->|"Close fails"| E
    H --> A
    G -->|"No"| I["Close and propagate 40001, suppressing any close failure"]
```

1. **Open a new transaction** obtains a connection for one attempt. **Read decide write and commit** runs the whole decision on it.
2. **Return the committed decision** is the success path. The decision may be to change a row or to leave it alone. The service returns it only after commit succeeds.
3. **Catch SQLSTATE 40001** recognizes a serialization failure from a statement or commit. The service attempts rollback. If rollback fails, it suppresses the rollback exception on the original failure and does not retry.
4. After a successful rollback, **Attempts left?** determines whether the service rethrows the serialization failure. The connection is closed on either path. If an exception is already escaping, a close failure is suppressed on it; otherwise a close failure propagates directly.
5. Only when attempts remain and close succeeds does the service **Wait a random short delay** and loop back to **Open a new transaction**. Exhaustion is an exception, not a business refusal. A connection error is not evidence that PostgreSQL rejected the transaction.

This service expects connections borrowed outside an existing transaction. If the `DataSource` uses a pool, closing the connection returns it to the pool; the pool must reset changed settings before lending it to a different caller. `javax.sql.DataSource` is part of Java SE, not a Jakarta EE API.

```java
package com.example.isolation;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.Objects;
import java.util.concurrent.ThreadLocalRandom;
import javax.sql.DataSource;

public final class OnCallService {

    private static final int MAX_ATTEMPTS = 4;
    private static final String SERIALIZATION_FAILURE = "40001";

    private final DataSource dataSource;

    public OnCallService(DataSource dataSource) {
        this.dataSource = Objects.requireNonNull(dataSource, "dataSource");
    }

    public boolean stepOff(long shiftId, String engineer)
            throws SQLException, InterruptedException {
        Objects.requireNonNull(engineer, "engineer");

        for (int attempt = 1; ; attempt++) {
            try (Connection connection = dataSource.getConnection()) {
                connection.setTransactionIsolation(Connection.TRANSACTION_SERIALIZABLE);
                connection.setAutoCommit(false);

                try {
                    boolean changed = countOnCall(connection, shiftId) > 1
                            && clearOnCall(connection, shiftId, engineer);
                    connection.commit(); // Commit can also report 40001.
                    return changed;
                } catch (SQLException | RuntimeException failure) {
                    try {
                        connection.rollback();
                    } catch (SQLException rollbackFailure) {
                        failure.addSuppressed(rollbackFailure);
                        throw failure;
                    }

                    if (!(failure instanceof SQLException sqlFailure)
                            || !SERIALIZATION_FAILURE.equals(sqlFailure.getSQLState())
                            || attempt == MAX_ATTEMPTS) {
                        throw failure;
                    }
                }
            }

            long maxDelayMillis = 10L << (attempt - 1);
            Thread.sleep(ThreadLocalRandom.current().nextLong(maxDelayMillis + 1));
        }
    }

    private long countOnCall(Connection connection, long shiftId) throws SQLException {
        try (var statement = connection.prepareStatement("""
                SELECT count(*)
                FROM shift_assignment
                WHERE shift_id = ? AND on_call
                """)) {
            statement.setLong(1, shiftId);
            try (var result = statement.executeQuery()) {
                result.next();
                return result.getLong(1);
            }
        }
    }

    private boolean clearOnCall(Connection connection, long shiftId, String engineer)
            throws SQLException {
        try (var statement = connection.prepareStatement("""
                UPDATE shift_assignment
                SET on_call = false
                WHERE shift_id = ? AND engineer = ? AND on_call
                """)) {
            statement.setLong(1, shiftId);
            statement.setString(2, engineer);
            return statement.executeUpdate() == 1;
        }
    }
}
```

`true` means one assignment changed and the commit succeeded. `false` means the transaction committed without changing an assignment: there was not enough coverage, or the requested assignment was not on call. A final exception is different from either decision. In particular, if the network drops after the server processes `COMMIT` but before Java sees the reply, the result may be unknown to the caller. Do not treat that as `40001` or blindly repeat an operation with external effects.

The random variation in the delay is called **jitter**. Here, the waits before retries are drawn from ranges of 0–10, 0–20, and 0–40 milliseconds. These are example limits, not recommended production timings. Four attempts cap how many times the method repeats the work, not how long the request can take. Pool waits and SQL execution time still need to fit the caller’s deadline.

Under load, conflict failures have a cost even when the next attempt succeeds: the database counts and may write again, and more attempts compete for connections. Track serialization failures, attempts per request, final failures, and time waiting for a connection. If most failures come from a few busy shifts, shorten the transactions and address the contention on those shifts before increasing the retry limit. Keep remote calls out of each attempt. PostgreSQL can discard an uncommitted row update; it cannot unsend a notification.

**Key points**
- Retry the read, decision, write, and commit together on `40001`.
- End the failed transaction and release the connection before waiting.
- Bound retries and distinguish a rejected transaction from an unknown commit outcome.

## What Isolation Levels Are NOT

### A replacement for expressing a one-row rule in SQL

A **lost update** occurs when one write erases the effect of another. Suppose budget 7 has two job slots. Two requests read `2`, subtract one in Java, and each sends an absolute assignment of `1`. Both report a reservation, but the database shows only one slot consumed. Unlike write skew, this problem involves two writes to the same row.

```mermaid
flowchart TD
    A["Budget starts at two slots"] --> B["Both requests read two first"]
    B --> C["Both write the literal one"]
    C --> D["One slot remains incorrectly"]
    A --> E["Both decrement in SQL"]
    E --> F["The second uses the updated row"]
    F --> G["Zero slots remain correctly"]
```

1. **Budget starts at two slots** is the starting state for both designs.
2. In the first design, **Both requests read two first**, so both calculate the same new value. **Both write the literal one**, and the second write does not reflect the first reservation. **One slot remains incorrectly** after two requests report success.
3. In the second design, **Both decrement in SQL**. PostgreSQL coordinates the two writes to the same row, and **The second uses the updated row** rather than a value read earlier by Java. **Zero slots remain correctly** after two reservations.

Create the example row, then run the `SELECT` in both sessions before either session runs the wrong `UPDATE`. Use PostgreSQL’s default `READ COMMITTED` level for this exercise.

```sql
CREATE TABLE job_budget (
    budget_id bigint PRIMARY KEY,
    slots_left integer NOT NULL CHECK (slots_left >= 0)
);

INSERT INTO job_budget (budget_id, slots_left) VALUES (7, 2);

SELECT slots_left FROM job_budget WHERE budget_id = 7;

UPDATE job_budget
SET slots_left = 1 -- Wrong: the caller calculated this from an earlier read.
WHERE budget_id = 7;
```

Reset the budget to two before trying the corrected version. Now each request issues only the conditional update:

```sql
UPDATE job_budget
SET slots_left = slots_left - 1 -- Right: use the row version being updated.
WHERE budget_id = 7 AND slots_left > 0
RETURNING slots_left;
```

If the second update has to wait for the first at `READ COMMITTED`, PostgreSQL rechecks the `WHERE` condition against the updated row and applies the subtraction there if it still matches. With one slot left at the start, only one request gets a row back. No returned row means no reservation. The database can enforce this rule directly because the decision and the quantity it protects live on the same row.

### A substitute for a rule every writer follows

`SERIALIZABLE` can ensure an outcome equivalent to a serial ordering. It cannot make a bad serial operation correct. If an admin script unconditionally marks the last engineer off call, that script breaks the rule even when no other transaction runs.

Review every path that can change coverage, including scripts and scheduled jobs. If they depend on the same read-and-decide rule, use the same isolation and decision protocol. Converting only the public API does not make the rest of the workload serializable.

### A promise that nothing waits

SSI read footprints do not block a concurrent writer, but ordinary write locks still can. Two requests updating the same assignment may wait on each other’s transaction to finish its write, and a serialization failure is not the same thing as a lock wait. Raising the isolation level does not make a heavily used row less contested.

Waiting and aborting also cost different things. A waiting transaction keeps its connection occupied. A failed transaction may do the work again. Keep attempts short, and measure which cost you are paying before changing the design.

**Key points**
- For a one-row rule, prefer a conditional write that can enforce the rule itself.
- Every path that can change the protected state must preserve the rule.
- Serializable execution does not eliminate write locks, waits, or retry costs.

## Putting It All Together

Start with the rule you need to protect. A request that reserves one slot on one row is different from a report that needs a consistent view, and both are different from a staffing decision that reads multiple rows and writes one of them. Choose the database guarantee for that shape of work, not for the importance of the endpoint.

```mermaid
flowchart TD
    A["What does the operation need"] --> B["A write that enforces the rule itself"]
    A --> C["Several reads from one stable view"]
    A --> D["A decision across related rows"]
    B --> E["Use a conditional write at Read Committed"]
    C --> F["Use a read-only Repeatable Read transaction"]
    D --> G["Use Serializable with bounded retries"]
    G -->|"Conflicts stay high"| H["Reduce contention or redesign the rule"]
```

1. **What does the operation need** asks which incorrect outcome you need to rule out.
2. **A write that enforces the rule itself** leads to **Use a conditional write at Read Committed**. The budget update is safe because competing writes to the same row cannot both consume the last slot.
3. **Several reads from one stable view** leads to **Use a read-only Repeatable Read transaction**. A roster and its count can agree even while other requests change the shift.
4. **A decision across related rows** leads to **Use Serializable with bounded retries** when the check and write cannot be enforced directly by one database operation. This is the on-call removal: the decision uses the group, while the update touches one assignment.
5. If **Conflicts stay high**, **Reduce contention or redesign the rule**. Keep work outside the transaction where possible, or change how the rule is represented so PostgreSQL can enforce it with less competing work.

For the report case, use a stable snapshot without asking PostgreSQL to make the report and concurrent changes serializable together:

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY; -- One view for both reads.

SELECT engineer
FROM shift_assignment
WHERE shift_id = 42 AND on_call
ORDER BY engineer;

SELECT count(*)
FROM shift_assignment
WHERE shift_id = 42 AND on_call;

COMMIT;
```

The roster and count agree for the snapshot, not necessarily for the moment the report reaches the user. That is exactly the contract a report often needs. It is not the contract for deciding whether to remove the next engineer.

For the write case, keep the concurrency exercise as a regression check. Test the ordering where both attempts read before either writes, then assert the final staffing rule, not which request wins. Also test what the caller sees when retries run out. An implementation that protects the database but reports an exhausted retry as a normal business refusal still gives the caller the wrong answer.

**Key points**
- Choose the weakest isolation level that protects the actual rule.
- Use a stable snapshot for a stable view, not as proof that a write is safe.
- Test a deliberate interleaving and assert the final state, not the winning request.
