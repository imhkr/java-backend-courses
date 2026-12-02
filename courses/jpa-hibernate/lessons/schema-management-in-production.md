# Schema Management in Production

The payments team wants to record the currency of each payment. In development, a fresh PostgreSQL database starts with a `payments` table and a required `currency_code` column. The tests pass. But production already has millions of payment rows, and the old application still inserts rows without that column.

The first release plan puts the new mapping and a `NOT NULL` constraint into one deployment. On a populated table, adding a required column without supplying values fails. Even if the team fills every old row first, the constraint still breaks old application instances during a rollout in which old and new instances run together.

The team splits the change. First, it adds a column that accepts `NULL`, while the new application learns to read old rows and write a currency for new ones. Then it fills historical rows in small transactions. Only after the old writers are gone does it make the column required.

The difference is not how the team spells `ALTER TABLE`. It is who runs each change, what must be true before it runs, and which application versions can still operate afterward.

**Production schema management is the practice of evolving database structure and stored data through versioned, observable changes that preserve compatibility with the applications using them.**

## Give Schema Changes One Owner

A schema defines the tables, columns, constraints, and other structures a database uses to store and protect data. A migration is a recorded change to that schema or its data. For the payments service, Flyway applies migrations written in SQL; Hibernate maps Java objects to the resulting tables and checks selected parts of that mapping when the application starts.

Hibernate can also generate database definition statements, or DDL. That is useful for a disposable database, where losing the contents is acceptable. It is a poor production release mechanism: Hibernate can see a field called `currencyCode`, but it cannot infer that historical payments were all in USD, when the old writers will stop, or how much lock wait your checkout traffic can tolerate.

```mermaid
flowchart LR
    Release["Release pipeline"] --> Job["Migration job"]
    Job --> History["Migration history"]
    Job --> Schema["Payments schema"]
    Job -->|Succeeds| Gate["Release pipeline approves rollout"]
    Gate --> App["Payments application"]
    App --> Schema
```

1. The **Release pipeline** starts the **Migration job** before it releases an application that requires the new column. If the job fails, the pipeline stops that release.
2. The **Migration job** uses the **Migration history** to find which versioned SQL files are pending and to detect unexpected edits to applied files.
3. The **Migration job** applies the pending SQL to the **Payments schema** with a database role permitted to change it.
4. After the required migrations succeed, the **Release pipeline** rolls out the **Payments application**.
5. The **Payments application** checks its mapping against the **Payments schema**, then uses a separate runtime role to read and write payment rows. That role does not own the table or have permission to alter it.

Here is the wrong production configuration. It makes application startup responsible for changing the database:

```yaml
spring:
  jpa:
    hibernate:
      ddl-auto: update # Each starting instance can attempt schema changes.
```

Use this `application.yml` for the application instead. Install Flyway and the PostgreSQL database module for Flyway in the migration job, and give that job access to the release's migration files. The example assumes one application schema, `public`, configured consistently for both roles.

```yaml
spring:
  flyway:
    enabled: false # The release pipeline runs Flyway separately.
  sql:
    init:
      mode: never
  jpa:
    hibernate:
      ddl-auto: validate # Inspect the schema without changing it.
```

Disabling Spring Boot's Flyway integration and SQL initializer leaves one path for production schema changes. Disabling them without adding a pipeline gate has the opposite problem: nothing applies the migration, and the new application fails validation when it cannot find `currency_code`. Make the job an actual dependency of the deployment, not a step someone remembers to run.

Flyway records applied versions and their checksums, fingerprints computed from the migration contents, in `flyway_schema_history` by default. Commit each migration alongside the application change. Once a version has run in a shared environment, fix it with a new version rather than editing it in place. Otherwise two databases can claim to be on the same version while having received different SQL. A controlled initial baseline is a separate onboarding step for an existing database; recording one does not verify that the database matches your assumed starting schema. In this lesson, the existing `public.payments` table is already under Flyway management.

**Key points**
- Use one migration owner and keep database change privileges out of the application role.
- Gate dependent application releases on migration success.
- Keep applied versioned migrations immutable; correct them with new versions.

## Expand, Backfill, and Contract

Assume `payments` has a `bigint` primary key named `id` and a `bigint` column named `amount_minor`, which stores the amount in the currency's smallest unit. Before this change, the service accepted only USD. Verify that business invariant against the records that established it; the currency cannot be recovered from the amount alone. If older payments can be in several currencies, your backfill needs a reliable source for each row instead of a blanket default.

*Expand* means adding structure that both application versions can live with. *Backfill* means populating existing rows. *Contract* means tightening or removing the old shape once nothing still depends on it. Here, contraction is making the new column required.

```mermaid
flowchart LR
    Expand["Add nullable column"] --> Deploy["Deploy compatible writers"]
    Deploy --> Drain["Drain old writers"]
    Drain --> Fill["Backfill historical rows"]
    Fill --> Verify["Verify no missing currencies"]
    Verify --> Contract["Require currency"]
```

1. **Add nullable column** creates `currency_code` without requiring rows to contain a value. Old writers can keep omitting it.
2. **Deploy compatible writers** rolls out code that supplies `currency_code` for new payments and treats a historical `NULL` as USD.
3. **Drain old writers** removes every process that can still insert a payment without currency, including scheduled jobs and consumers that are deployed separately.
4. **Backfill historical rows** fills missing values in batches, leaving values written by the new application alone.
5. **Verify no missing currencies** checks the result on the primary database. This check is useful only if no active write path can reintroduce a missing value.
6. **Require currency** moves the verified rule into the database. With no default, an insert that omits `currency_code` fails. An update can omit the column as long as the resulting value is non-null.

The tempting one-step expansion below is wrong for this rollout. On the existing populated table, PostgreSQL cannot add a required column with no value for the existing rows.

```sql
ALTER TABLE public.payments
    ADD COLUMN currency_code varchar(3) NOT NULL; -- Existing rows have no value.
```

Release `V012__add_payment_currency.sql` instead:

```sql
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.payments
    ADD COLUMN currency_code varchar(3); -- Old inserts can still omit the column.
```

These migration examples assume Flyway executes each file in its own PostgreSQL transaction, with transaction grouping disabled. `SET LOCAL` applies only within that transaction. Adding this column without a default does not require PostgreSQL to rewrite the existing table, but the statement still needs an exclusive table lock. The two-second lock timeout is an example of a deployment policy, not a universal setting.

The compatible application maps the new column and supplies its value for every new payment. It distinguishes a missing historical value from a supplied value without storing the fallback as a side effect of reading the entity.

```java
package com.example.payments;

import java.util.Currency;
import java.util.Objects;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "payments", schema = "public")
public class Payment {
    private static final String HISTORICAL_CURRENCY = "USD";

    @Id
    private Long id;

    @Column(name = "amount_minor", nullable = false)
    private long amountMinor;

    @Column(name = "currency_code", length = 3)
    private String currencyCode;

    protected Payment() {
    }

    public Payment(long id, long amountMinor, Currency currency) {
        this.id = id;
        this.amountMinor = amountMinor;
        this.currencyCode = Objects.requireNonNull(currency, "currency")
                .getCurrencyCode();
    }

    public Currency currency() {
        // A missing value is valid only for a historical payment.
        return Currency.getInstance(
                currencyCode == null ? HISTORICAL_CURRENCY : currencyCode);
    }
}
```

Compatibility has a business meaning as well as a SQL meaning. While old instances still assume USD, keep accepting only USD even though the new code can store another currency. Otherwise an old instance could read a new EUR payment and treat it as USD. Do not enable non-USD traffic until all readers that assume USD are gone and your rollback plan no longer relies on them.

**Key points**
- Expand the schema before new code depends on it.
- Backfill from a verified business fact, not from a convenient default.
- Retire incompatible readers and writers before tightening the schema or enabling new behavior.

## Under the Hood

There are two startup paths. The migration job builds a Flyway instance configured with database connection details and migration locations. The application builds a JPA `EntityManagerFactory`, the factory that holds the mapping for the persistence unit and creates entity managers at runtime. Only the first path should issue schema-changing SQL in production.

```mermaid
sequenceDiagram
    participant Job as Migration job
    participant Fly as Flyway
    participant DB as PostgreSQL
    participant App as Payments app
    participant ORM as Hibernate
    Job->>Fly: Call migrate
    Fly->>DB: Read history and coordinate
    Fly->>DB: Run pending SQL
    Fly->>DB: Record applied version
    Fly-->>Job: Return migration result
    App->>ORM: Build factory with validate
    ORM->>DB: Read schema metadata
    DB-->>ORM: Return table and column info
    ORM-->>App: Return factory or fail startup
```

1. The **Migration job** starts Flyway, whose Java entry point for this operation is `Flyway.migrate()`. A command-line job can invoke the same operation with `flyway migrate`.
2. **Flyway** reads the history in **PostgreSQL** and coordinates with other migration runs against the same history. This keeps two runners from independently deciding to apply the same version. It does not prevent ordinary application sessions from querying `payments`.
3. **Flyway** sends the pending SQL to **PostgreSQL**. PostgreSQL executes the statements in order and acquires the locks each statement requires. The history coordination that Flyway performs does not make a table lock free.
4. **Flyway** records the applied version in **PostgreSQL**. For the transactional SQL migrations shown here, a successful commit makes the schema change and its success record durable together; a failed transaction does not leave a successful version behind.
5. **Flyway** returns the result to the **Migration job**. The release pipeline starts the dependent app rollout only after the job succeeds.
6. The **Payments app** asks **Hibernate** to build the persistence factory. Boot passes the configured `validate` action to Hibernate as part of factory setup.
7. **Hibernate** reads schema metadata from **PostgreSQL** using JDBC. It is checking database structure against the mapping, not reading individual `Payment` entities.
8. **PostgreSQL** returns table and column information. **Hibernate** uses it to check that mapped tables and columns exist and that column types are compatible.
9. **Hibernate** completes factory setup for the **Payments app** if validation passes. A missing mapped column prevents the factory bean from initializing, so the new instance does not start successfully.

On the migration side, Flyway resolves files such as `V012__add_payment_currency.sql` from its configured locations, parses the version from the filename, and compares them with the applied history. It works from that comparison, not from the entity classes. The job's calling thread waits for the JDBC operations to finish. PostgreSQL does the SQL work in the server process serving the connection; if the `ALTER TABLE` is waiting for a lock, the application deployment does not advance just because the migration file was discovered successfully.

On the application side, Boot configures a `LocalContainerEntityManagerFactoryBean`. During initialization, the bean calls `createContainerEntityManagerFactory(...)` on the provider supplied by `HibernateJpaVendorAdapter`: Spring's `SpringHibernateJpaPersistenceProvider`, a subclass of Hibernate's `HibernatePersistenceProvider`. Hibernate reads mapping sources such as `@Table` and `@Column` and builds an in-memory model of the mapped database objects. In this example the startup thread waits for bootstrap and validation; Hibernate does not defer validation until a request first queries `Payment`.

As Hibernate creates its `SessionFactory`, which also implements `EntityManagerFactory`, `SchemaManagementToolCoordinator` dispatches the configured schema action. For `validate`, Hibernate uses a `SchemaValidator`, not a schema migrator. The validator compares the mapping model to metadata extracted from JDBC. The relevant difference is concrete: if `Payment` maps `public.payments.currency_code` and the column does not exist, startup fails. If the column exists and has a compatible type but some rows still contain `NULL`, that fact does not make this mapping fail validation.

This check runs for each factory built, not for each transaction. Requests use the existing factory and the mapping it already built. An older, already-running instance does not rerun validation when the migration commits. And even if an old instance restarts and validates successfully, it can still fail later on `INSERT` if it omits a column the database now requires. A passing startup check is not a compatibility test for every SQL statement the application might issue.

### See It Yourself

On a disposable database that has the schema through version 11, start the new application with `ddl-auto: validate` before running version 12. Read the innermost startup exception for the missing column. Run the migration job, then restart the application against the same database. To observe the exact point at which the startup path chooses validation, set a breakpoint in Hibernate's `SchemaManagementToolCoordinator.process`. Compare what you see there with the applied Flyway record:

```sql
SELECT installed_rank, version, script, checksum, success
FROM public.flyway_schema_history
WHERE version = '012'
ORDER BY installed_rank;
```

This example stores the history table in `public` and uses the version from the example filename. The history query tells you whether Flyway recorded the migration. The startup test tells you whether the application's mapping matches what its database connection actually sees. Both are useful when a job and the application were accidentally pointed at different databases.

**Key points**
- Flyway compares migration files with history and sends SQL; Hibernate compares mappings with database metadata.
- Hibernate validation happens when the persistence factory is built, not on each request.
- Passing validation does not prove that data, constraints, or rollout compatibility are correct.

## Control Lock Time and Backfill Load

A table lock coordinates concurrent access to a table. PostgreSQL operations that change table structure often need locks that conflict with normal reads or writes. A schema change that takes milliseconds once granted a lock can still hurt production if it waits behind a long transaction. A queued exclusive lock request can also make later traffic wait behind it. You get a latency incident without having changed a single row.

A backfill has a different cost. PostgreSQL updates create new row versions, and write-ahead log records, or WAL, describe changes for crash recovery and can be streamed to replicas. A large update can create a burst of WAL, delay replicas, and leave old row versions for vacuum to reclaim. Putting it all in one transaction also means there is no committed progress until the last row finishes.

```mermaid
flowchart LR
    Batch["Run one batch"] -->|Commits with returned IDs| Cursor["Save greatest returned ID"]
    Batch -->|Commits without returned IDs| Check["Check for remaining NULLs in range"]
    Batch -->|Fails| Roll["Roll back batch"]
    Roll --> Decide["Classify failure"]
    Decide -->|Retryable| Retry["Wait with backoff"]
    Retry --> Batch
    Decide -->|Needs a fix| Stop["Stop and investigate"]
    Cursor --> Observe["Check database load"]
    Check -->|None remain| Done["Finish"]
    Check -->|Some remain| Observe
    Observe -->|Over budget| Pause["Pause batch runner"]
    Pause -->|Load recovers| Batch
    Observe -->|Within budget| Batch
```

1. **Run one batch** updates a bounded group of rows in its own transaction. Commit makes its changes visible to subsequent snapshots and releases the batch's locks.
2. If the batch fails, **Roll back batch** and leave the saved cursor unchanged.
3. **Classify failure** before retrying. A short lock conflict may justify a retry with backoff; bad SQL or missing permission needs a fix.
4. If the batch commits and returns IDs, **Save greatest returned ID** as the new cursor regardless of whether the runner then pauses.
5. If the batch commits without returning IDs, **Check for remaining NULLs in range** with a fresh query above the saved cursor and at or below the fixed upper bound. Finish only if none remain; otherwise keep the cursor unchanged. Concurrent writers may have populated every selected candidate while leaving other rows in range.
6. **Check database load** against the service's limits for primary latency, lock waits, and replica lag. If load is over budget, pause until it recovers. Start the next batch from the saved cursor.

Don't put this into a versioned migration that must complete before the application can deploy:

```sql
UPDATE public.payments
SET currency_code = 'USD'
WHERE currency_code IS NULL; -- One transaction may update millions of rows.
```

Instead, use a restartable batch runner. Capture an upper ID bound once after draining the old writers. The SQL below is a PostgreSQL prepared statement: `$1` is the previous committed ID and `$2` is that upper bound. For this example, IDs are positive and the initial cursor is `0`. Start with 500 rows, measure, then adjust the batch size or the delay between batches.

```sql
PREPARE backfill_payment_currency(bigint, bigint) AS
WITH batch AS (
    SELECT id
    FROM public.payments
    WHERE id > $1
      AND id <= $2
      AND currency_code IS NULL
    ORDER BY id
    LIMIT 500
)
UPDATE public.payments AS payment
SET currency_code = 'USD'
FROM batch
WHERE payment.id = batch.id
  AND payment.currency_code IS NULL -- Do not overwrite a populated value.
RETURNING payment.id;
```

For a manual run on a database where the captured upper bound is `8250000`, execute the prepared statement in the same database session:

```sql
BEGIN;
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '10s';
EXECUTE backfill_payment_currency(0, 8250000);
COMMIT;
```

In an automated runner, take the maximum of the returned IDs; `RETURNING` does not promise ID order. Save the cursor only after a successful commit. If the job dies after the commit but before saving the cursor, reprocessing that range is safe because the update ignores rows already populated. This example assumes a single batch runner and no permitted write path that changes a populated currency back to `NULL`. A parallel runner needs explicit work partitioning or a way to revisit skipped rows; simply skipping locked rows and advancing a shared cursor can leave gaps. A batch limit bounds the number of updates, not the number of index entries examined when missing values are sparse. Keep the statement timeout and investigate recurring timeouts rather than raising it blindly.

Use PostgreSQL's session activity view to distinguish lock waits from a slow-running statement. Run this while a migration or backfill appears stuck:

```sql
SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers, query
FROM pg_stat_activity
WHERE datname = current_database()
  AND wait_event_type = 'Lock';
```

Inspect the listed blocking sessions before deciding what to do. An idle session can still hold a lock if it has an open transaction. In production, coordinate with the owner of a blocking transaction rather than terminating it as the first response. `lock_timeout` limits each lock acquisition wait; `statement_timeout` limits statement duration, including time spent waiting. Neither limits an entire release.

**Key points**
- Plan separately for waiting on DDL locks and for the work performed after locks are granted.
- Commit small batches, checkpoint after commit, and slow down before traffic feels the backfill.
- Rehearse on a populated database while another session holds a conflicting lock.

## What Schema Management Is NOT

```mermaid
flowchart LR
    Check["Choose the question"] --> Mapping["Can Hibernate map it"]
    Check --> Rules["Does PostgreSQL enforce it"]
    Check --> Rollback["Can the old app run"]
```

1. **Choose the question** before selecting a check. Mapping, enforcement, and rollback depend on different evidence.
2. **Can Hibernate map it** is answered in part by starting the new application against the target schema with validation enabled.
3. **Does PostgreSQL enforce it** is answered by inspecting the database constraints and testing allowed and rejected writes on a disposable database.
4. **Can the old app run** is answered by running the older application against the expanded or contracted schema and exercising its actual read and write paths.

### Not an ORM Mapping Setting

Changing `@Column(nullable = false)` tells Hibernate that an attribute is intended to be required. It is not a deployment plan, and with `ddl-auto: validate` it does not execute an `ALTER TABLE`. Even after adding the annotation, a JDBC client or a bulk loader is governed by the database constraint, not by annotations in the payments application. Put the rule in PostgreSQL if all writers must obey it.

### Not Proof of the Data

A successful Flyway validation checks migration history against migration files; a successful Hibernate validation checks parts of the mapping against schema metadata. Neither proves that the original USD assumption was true or that no writer can put a row back into the missing-currency state. Check the data on the primary before tightening the rule:

```sql
SELECT EXISTS (
    SELECT 1
    FROM public.payments
    WHERE currency_code IS NULL
) AS has_missing_currency;
```

`false` means that the query's snapshot contained no missing currency. It does not fence off future writes. Establish that property by draining incompatible writers and, at the appropriate point in the rollout, installing a database constraint. Also note that finding no matching row may require scanning the table; schedule even verification queries with their cost in mind.

### Not a Universal Undo Button

Rolling back a deployment replaces application code. It does not revert a committed schema migration or restore values overwritten by a backfill. The original binary remains a rollback option only while the stored data is safe for a USD-only reader and PostgreSQL still accepts inserts that omit `currency_code`. The `NOT VALID` check closes that insert path as soon as it commits, before `SET NOT NULL` changes the column definition. The old binary can still pass startup validation and then fail on its first insert.

Keep the compatible release as your recovery target after contraction. If you must reopen the old write path, plan that as a new schema change and check the data and behavior implications first. A database restore is a separate recovery operation; restoring to an earlier point can also undo unrelated successful payments written after that point.

**Key points**
- Mapping validation, database enforcement, and compatibility testing answer different questions.
- Verify historical data and prevent incompatible writes before relying on a stricter rule.
- Know which binary you can roll back to at every migration boundary.

## Putting It All Together

Ship the expand migration and compatible application first. Keep the contraction files out of that release's active Flyway locations: `migrate` applies pending versions it discovers, not just the one named in a release note. Backfill separately and verify the outcome. Then release the stricter schema in three transactional migrations, with one commit per file.

```mermaid
flowchart LR
    Gate["Confirm contract readiness"] --> Guard["Add unvalidated check"]
    Guard --> Scan["Validate check"]
    Scan --> Required["Set NOT NULL"]
    Required --> Cleanup["Drop redundant check"]
    Cleanup --> Code["Remove read fallback"]
```

1. **Confirm contract readiness** means all writers supply a currency, the backfill is committed, the primary has no missing values, and the recovery binary can operate without the old insert behavior.
2. **Add unvalidated check** makes PostgreSQL check new inserts and updates without scanning old rows during the statement that adds the constraint.
3. **Validate check** proves existing rows meet the same rule. PostgreSQL can scan the table under a lock that permits ordinary reads and writes because the check already applies to new or updated rows.
4. **Set NOT NULL** makes requiredness a property of the column. PostgreSQL can skip another table scan because the valid check proves the column cannot contain `NULL`.
5. **Drop redundant check** removes the check in a separate statement after the column-level rule is in place. Do not combine the drop with the `SET NOT NULL` statement if you need the valid check to avoid the scan.
6. **Remove read fallback** simplifies the Java code after the database rule is in place everywhere that version can connect. A missing currency is then an error, not an expected historical state.

The first file, `V013__guard_payment_currency.sql`, still needs a brief exclusive table lock. `NOT VALID` postpones scanning historical rows; it does not postpone enforcement for writes.

```sql
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.payments
    ADD CONSTRAINT payments_currency_present
    CHECK (currency_code IS NOT NULL) NOT VALID;
```

The second file, `V014__validate_payment_currency.sql`, validates the guard under a `SHARE UPDATE EXCLUSIVE` lock. That lock allows ordinary reads and writes, but conflicts with some maintenance operations and other schema changes. The scan still consumes I/O. Keeping this in a separate transaction avoids holding the first file's exclusive lock across the scan.

```sql
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15min';

ALTER TABLE public.payments
    VALIDATE CONSTRAINT payments_currency_present;
```

The final file, `V015__require_payment_currency.sql`, still needs an exclusive lock. It keeps the validated check in place for the first statement and drops it in the second. If validation times out in version 14, version 13 remains committed and continues enforcing the guard; do not disable it just to make the pipeline green. Investigate and retry the failed stage when it is safe.

```sql
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.payments
    ALTER COLUMN currency_code SET NOT NULL;

ALTER TABLE public.payments
    DROP CONSTRAINT payments_currency_present;
```

Rehearse two distinct paths before release. Build a database from the migration history to catch missing dependencies between files. Separately, migrate a database from the previous release with representative historical rows and both application versions running; an empty database cannot reveal an incorrect USD assumption or an old insert that fails during overlap. After contraction, verify that the compatible release still writes successfully and that a direct insert omitting currency fails on the required column. Use valid values for the other fields so a different constraint cannot accidentally make that last check pass.

The extra phases are worth it when tables are large, writes are continuous, or rollback matters. If a small internal service can stop all writers during an approved maintenance window, a direct, measured migration may be simpler. Keep the same ownership rule either way: the migration changes the database, the application verifies its mapping, and the release proceeds only when the next application's assumptions are true.

**Key points**
- Publish migration versions only when their prerequisites are satisfied.
- Separate creation, validation, and final tightening so the longest operation does not hold the strongest lock.
- Test upgrades from real prior states, not just fresh installs.
