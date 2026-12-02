# Spring Batch Fundamentals

Your billing team needs one closing balance per account at the end of each day. The first version is a Java loop: fetch an account, calculate its closing balance, and insert a statement. It works until the database drops the connection halfway through. Now you have a more urgent question than how to fix the connection: which accounts did the loop finish?

Putting the entire run in one database transaction makes the changes all-or-nothing. If the transaction rolls back, none of the statements commit, and the next attempt starts from the first account. If the connection drops during `COMMIT`, check the durable state before retrying. You want a smaller unit of recovery, not just a larger timeout.

In the replacement, you freeze the input for one statement date and commit every 100 accounts. Each commit also records a *checkpoint*: the position from which the next attempt can safely continue. If account 150 fails, accounts 1 through 100 stay committed, and the next attempt starts at 101.

The same design works for a bulk import. Instead of calculating balances, you map source records to target records. The business rule changes, but the operational questions stay the same: what work did you ask for, how much committed, and what should happen when you run it again?

**Spring Batch is a Java framework for defining bulk work, executing it in recorded attempts, and restarting eligible failed work from saved progress.**

## The Unit of Recovery

A `Job` is a named definition of work. Our `statementJob` has one `Step`, a named stage called `buildStatements`. A job can have several steps, but you do not need one step per operation on a row. Reading an account, calculating its balance, and writing its statement belong together because they advance the same checkpoint.

A `JobInstance` identifies one logical run of a job. Its identity is the job name plus the names and values of its *identifying job parameters*. Here, `statementDate=2026-11-30` identifies one instance of `statementJob`. The same job name with `statementDate=2026-12-01` identifies a different instance. A `JobExecution` records one attempt at an instance. A `StepExecution` records one attempt at a step, including its status and counts.

The `JobRepository` is the interface Spring Batch uses to store and look up those records. In this lesson it uses PostgreSQL. It stores execution metadata, including saved step state; it does not replace the table where you store customer statements.

```mermaid
flowchart TD
    A["statementJob + statementDate=2026-11-30"]
    B["November 30 instance"]
    C["Attempt 1: job execution"]
    D["Attempt 2: job execution"]
    E["Attempt 1: step execution"]
    F["Attempt 2: step execution"]
    A --> B
    B --> C
    B --> D
    C --> E
    D --> F
    E -->|"Saved checkpoint"| F
```
1. `statementJob` with `statementDate=2026-11-30` identifies the `November 30 instance`. Starting this work again with the same identifying parameters does not create a second instance.
2. `Attempt 1: job execution` records the first try at that instance. If it fails and the work can restart, `Attempt 2: job execution` records a new try at the same instance.
3. `Attempt 1: step execution` records what `buildStatements` did in the first try. `Attempt 2: step execution` records what it does in the second.
4. The `Saved checkpoint` makes the previously committed reader position available to the second step execution. The old execution remains part of the history; the new execution does not overwrite it.

A *chunk* is a bounded group of items handled as a unit of work. In our step, the target is 100 input items per transaction; the final group may be smaller. `ItemReader.read()` supplies one input at a time and returns `null` when the input is exhausted. `ItemProcessor.process()` transforms one input into an output; returning `null` here means *filter this item*, not *stop reading*. `ItemWriter.write()` receives the resulting group of output items. That distinction matters: a step can read 100 items, filter 10, and write 90 in the same chunk.

You could put your own loop around JDBC and get the same commit boundaries. What you would also have to build is a way to identify runs, record attempts, restore progress, and distinguish a completed run from a failed one. If one SQL statement already expresses the whole operation and meets your recovery needs, prefer that statement. Do not move rows through Java just to call the work a batch job.

**Key points**
- A job defines work; an instance identifies it; an execution records one attempt.
- A step owns a stage of work and its progress.
- A chunk bounds the work between commits; it does not promise a fixed number of writes.

## Build a Restartable Statement Job

Use an input snapshot: a set of rows that remains unchanged for the duration of the job and any restart. Each row contains the opening balance and the day's net activity in cents. The processor adds them. The writer stores the closing balance under a key made up of the date and account ID.

```mermaid
flowchart LR
    A["statement_input"]
    B["JdbcPagingItemReader"]
    C["StatementInput"]
    D["ItemProcessor"]
    E["DailyStatement"]
    F["JdbcBatchItemWriter"]
    G["daily_statement"]
    A --> B --> C --> D --> E --> F --> G
```
1. `statement_input` contains the frozen rows. `JdbcPagingItemReader` queries the rows for the requested date in account order.
2. `JdbcPagingItemReader` maps each database row to a `StatementInput`, so the next part of the step receives Java values rather than a JDBC row.
3. `StatementInput` goes to the `ItemProcessor`, which adds opening balance and activity to produce a `DailyStatement`.
4. Each `DailyStatement` enters the output group passed to `JdbcBatchItemWriter`. The writer sends the group's SQL operations to PostgreSQL.
5. `daily_statement` holds the results. Its key lets the writer replace the value for a date and account instead of adding a second row on replay.

### Set Up the Database and Application

Use a fresh PostgreSQL database named `statements`. Save this as `schema.sql` in the project root and apply it with `psql`. It creates the business tables, not the Batch metadata tables. Two dates let you run one successful example and then fail a different instance without changing the first one's history.

```sql
CREATE TABLE statement_input (
    statement_date date NOT NULL,
    account_id bigint NOT NULL,
    opening_cents bigint NOT NULL,
    activity_cents bigint NOT NULL,
    PRIMARY KEY (statement_date, account_id)
);

CREATE TABLE daily_statement (
    statement_date date NOT NULL,
    account_id bigint NOT NULL,
    closing_cents bigint NOT NULL,
    PRIMARY KEY (statement_date, account_id)
);

INSERT INTO statement_input
    (statement_date, account_id, opening_cents, activity_cents)
SELECT dates.statement_date, accounts.account_id, 1000, accounts.account_id * 3
FROM (VALUES (DATE '2026-11-30'), (DATE '2026-12-01')) AS dates(statement_date)
CROSS JOIN generate_series(1, 205) AS accounts(account_id);
```

Use the JDBC Batch starter because a checkpoint must survive the Java process. A repository that keeps no durable state is not suitable for this job. Let Boot configure the Batch infrastructure; this example does not add `@EnableBatchProcessing`.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>statement-batch</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-batch-jdbc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.postgresql</groupId>
            <artifactId>postgresql</artifactId>
            <scope>runtime</scope>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Save the configuration as `src/main/resources/application.yml`. The first local launch will explicitly enable metadata schema initialization. The default stays off so later launches use the same tables. In production, create and upgrade those tables through database migrations that match the Spring Batch version.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/statements
    username: ${STATEMENTS_DB_USER}
    password: ${STATEMENTS_DB_PASSWORD}
  batch:
    jdbc:
      initialize-schema: never
```

Place the Java files under `src/main/java/com/example/statements/`, with one file per public type. This is a command-line application: Boot runs the single job at startup, then the main method exits through Boot's exit-code mechanism.

```java
package com.example.statements;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class StatementBatchApplication {

    public static void main(String[] args) {
        System.exit(SpringApplication.exit(
                SpringApplication.run(StatementBatchApplication.class, args)));
    }
}
```

```java
package com.example.statements;

import java.time.LocalDate;

public record StatementInput(
        LocalDate statementDate, long accountId, long openingCents, long activityCents) {
}
```

```java
package com.example.statements;

import java.time.LocalDate;

public record DailyStatement(LocalDate statementDate, long accountId, long closingCents) {
}
```

### Wire the Step

A *page* is a group fetched by one reader query. The page size and chunk size are both 100 here, but they control different things: how often the reader fetches from PostgreSQL and how often the step commits. Matching them makes the restart example easy to follow.

`@StepScope` gives the reader a target object for each step execution. That lets it bind the current `statementDate` when the step runs and keeps one execution's mutable reader position out of another. Return the concrete reader type so the scoped proxy exposes its stream lifecycle as well as its read method. `DataSource` is a Java SE JDBC interface; its package is `javax.sql`.

```java
package com.example.statements;

import java.sql.Date;
import java.time.LocalDate;
import java.util.Map;
import javax.sql.DataSource;

import org.springframework.batch.core.configuration.annotation.StepScope;
import org.springframework.batch.core.job.Job;
import org.springframework.batch.core.job.builder.JobBuilder;
import org.springframework.batch.core.repository.JobRepository;
import org.springframework.batch.core.step.Step;
import org.springframework.batch.core.step.builder.StepBuilder;
import org.springframework.batch.infrastructure.item.ItemProcessor;
import org.springframework.batch.infrastructure.item.database.JdbcBatchItemWriter;
import org.springframework.batch.infrastructure.item.database.JdbcPagingItemReader;
import org.springframework.batch.infrastructure.item.database.Order;
import org.springframework.batch.infrastructure.item.database.builder.JdbcBatchItemWriterBuilder;
import org.springframework.batch.infrastructure.item.database.builder.JdbcPagingItemReaderBuilder;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.transaction.PlatformTransactionManager;

@Configuration(proxyBeanMethods = false)
public class StatementBatchConfiguration {

    private static final int CHUNK_SIZE = 100;

    private final DataSource dataSource;
    private final JobRepository jobRepository;
    private final PlatformTransactionManager transactionManager;

    public StatementBatchConfiguration(
            DataSource dataSource,
            JobRepository jobRepository,
            PlatformTransactionManager transactionManager) {
        this.dataSource = dataSource;
        this.jobRepository = jobRepository;
        this.transactionManager = transactionManager;
    }

    @Bean
    @StepScope
    JdbcPagingItemReader<StatementInput> statementReader(
            @Value("#{jobParameters['statementDate']}") String statementDate) throws Exception {
        return new JdbcPagingItemReaderBuilder<StatementInput>()
                .name("statementReader")
                .dataSource(dataSource)
                .selectClause("select statement_date, account_id, opening_cents, activity_cents")
                .fromClause("from statement_input")
                .whereClause("where statement_date = :statementDate")
                .parameterValues(Map.of("statementDate", Date.valueOf(LocalDate.parse(statementDate))))
                .sortKeys(Map.of("account_id", Order.ASCENDING)) // Unique within this date.
                .pageSize(CHUNK_SIZE)
                .rowMapper((rows, rowNumber) -> new StatementInput(
                        rows.getObject("statement_date", LocalDate.class),
                        rows.getLong("account_id"),
                        rows.getLong("opening_cents"),
                        rows.getLong("activity_cents")))
                .saveState(true)
                .build();
    }

    @Bean
    ItemProcessor<StatementInput, DailyStatement> statementProcessor() {
        return input -> new DailyStatement(
                input.statementDate(),
                input.accountId(),
                Math.addExact(input.openingCents(), input.activityCents()));
    }

    @Bean
    JdbcBatchItemWriter<DailyStatement> statementWriter() {
        return new JdbcBatchItemWriterBuilder<DailyStatement>()
                .dataSource(dataSource)
                .sql("""
                        INSERT INTO daily_statement (statement_date, account_id, closing_cents)
                        VALUES (:statementDate, :accountId, :closingCents)
                        ON CONFLICT (statement_date, account_id)
                        DO UPDATE SET closing_cents = EXCLUDED.closing_cents
                        """)
                .itemSqlParameterSourceProvider(statement -> new MapSqlParameterSource()
                        .addValue("statementDate", Date.valueOf(statement.statementDate()))
                        .addValue("accountId", statement.accountId())
                        .addValue("closingCents", statement.closingCents()))
                .build();
    }

    @Bean
    Step buildStatements(
            JdbcPagingItemReader<StatementInput> statementReader,
            ItemProcessor<StatementInput, DailyStatement> statementProcessor,
            JdbcBatchItemWriter<DailyStatement> statementWriter) {
        return new StepBuilder("buildStatements", jobRepository)
                .<StatementInput, DailyStatement>chunk(CHUNK_SIZE)
                .transactionManager(transactionManager) // Use the JDBC transaction for the chunk.
                .reader(statementReader)
                .processor(statementProcessor)
                .writer(statementWriter)
                .build();
    }

    @Bean
    Job statementJob(Step buildStatements) {
        return new JobBuilder("statementJob", jobRepository)
                .start(buildStatements)
                .build();
    }
}
```

Set `STATEMENTS_DB_USER` and `STATEMENTS_DB_PASSWORD` for the application. The `psql` command uses its own PostgreSQL authentication settings. Run the following against the fresh database:

```bash
psql -h localhost -U "$STATEMENTS_DB_USER" -d statements -f schema.sql
mvn package
java -jar target/statement-batch-0.0.1-SNAPSHOT.jar \
  --spring.batch.jdbc.initialize-schema=always statementDate=2026-11-30
```

`statementDate=2026-11-30` is a job parameter; the argument beginning with `--spring` is Boot configuration. This launch should produce 205 statements for November 30. The writer uses an *upsert*: it inserts a missing row or replaces its value on a key conflict. The replacement is deliberate. Replaying the same frozen source produces the same closing balance rather than applying the day's activity twice.

**Key points**
- Bind execution-specific inputs with step scope, not with mutable singleton fields.
- Page size controls fetching; chunk size controls the transaction boundary.
- Use the JDBC repository and a JDBC transaction manager when target writes and progress must commit together.

## Under the Hood

The `@Bean` methods build definitions, not executions. During application startup, `StepBuilder.chunk(100)` selects the chunk-oriented builder, which builds a `ChunkOrientedStep`. `JobBuilder.start(Step)` returns a `SimpleJobBuilder`; calling `build()` on it creates the linear `SimpleJob`. The job and step exist before launch; the reader's scoped target does not need to exist until the step opens it. Once startup reaches application runners, Boot's `JobLauncherApplicationRunner` hands the job and its parameters to Spring Batch's launch infrastructure.

```mermaid
sequenceDiagram
    participant Launch as Launch
    participant Repo as JobRepository
    participant Job as SimpleJob
    participant Step as Chunk step
    participant DB as PostgreSQL
    Launch->>Repo: Create job execution
    Repo->>DB: Store job attempt
    Launch->>Job: Execute job
    Job->>Repo: Register step execution
    Repo->>DB: Store step attempt
    Job->>Step: Execute step
    Step->>DB: Read page and write outputs
    Step->>Repo: Save chunk progress
    Repo->>DB: Update counts and context
    Step->>DB: Commit chunk
    Step-->>Job: Return after status update
    Job->>Repo: Save final job status
    Repo->>DB: Update job attempt
```
1. `Launch` asks `JobRepository` to create an execution for the job name and identifying parameters. `JobRepository` records the attempt in `PostgreSQL`. It either associates the attempt with an existing eligible instance or records a new instance.
2. `Launch` executes `SimpleJob` with that execution. `SimpleJob`, through its step handling code, registers a `StepExecution` with `JobRepository`, which stores the step attempt in `PostgreSQL`. On restart, the new step execution has access to the saved state of the prior attempt.
3. `SimpleJob` invokes the `Chunk step`. The step opens its reader, then drives reads, processing, and writes. `PostgreSQL` supplies a page of input and accepts the output SQL. The diagram shows one successful chunk; the step repeats this part until input is exhausted.
4. The `Chunk step` asks `JobRepository` to save progress. The repository writes the step counts and saved reader state to `PostgreSQL`. In this example, those changes and the statement writes share a JDBC transaction.
5. The `Chunk step` commits through the transaction manager. `PostgreSQL` makes both the output and its checkpoint durable. When the step finishes, it records its final status before returning control to `SimpleJob`.
6. `SimpleJob` finishes with a job status. `JobRepository` writes that status to the job execution in `PostgreSQL`. This final status update is not the commit that made the individual statements durable.

### What Happens Inside One Chunk

`AbstractStep.execute(...)` provides the step lifecycle around the chunk work. One piece of that lifecycle is opening the registered streams. An `ItemStream` is an object that can open, save, and close its state through `open`, `update`, and `close`. `JdbcPagingItemReader` implements that contract. Its `open` receives the step's `ExecutionContext`, a map of saved values. On a first run there is no saved reader position; on a restart the reader can restore one before returning the next item.

`JdbcPagingItemReader.read()` serves mapped rows from an in-memory page, querying for another page when needed. The first query restricts results to the date and sorts by `account_id`. A later page uses the last sort key to continue. For the page after account 100, think of a query with `statement_date = ? AND account_id > ?`, ordered by account ID and limited to 100 rows. The composite input key makes that order unambiguous within the date.

The step calls the processor with one `StatementInput` at a time. It passes accepted outputs to `JdbcBatchItemWriter.write(...)` in a `Chunk<DailyStatement>`. The writer maps the records to named SQL parameters and uses `NamedParameterJdbcTemplate.batchUpdate(...)`. The JDBC batch is a way to submit multiple parameter sets; the transaction, not the JDBC batch itself, is what gives the writes their shared commit boundary.

There is no worker pool in this step. The thread executing it drives the reader, processor, writer, and checkpoint calls. Spring binds a JDBC connection to that thread for the local transaction. The writer and the JDBC repository can participate together because the example uses the same data source and transaction manager. Moving just the repository to a different database would break that assumption; two independent local transactions do not become atomic just because one thread starts both.

After a successful write, the step calls `ItemStream.update(...)` so the reader can record progress in the `ExecutionContext`. The step persists that state through `JobRepository.updateExecutionContext(...)` and records execution counts through `JobRepository.update(...)`. At the first committed boundary, the paging reader has a position after account 100. Fetching the next page may move its in-memory position forward, but that is not a new durable checkpoint. If the next chunk rolls back, a restart opens a new reader with the previous committed state.

### See It Yourself

After the successful November 30 launch, run the following SQL in `psql`. It sets up a reproducible writer failure for the second date, without changing the input snapshot.

```sql
ALTER TABLE daily_statement ADD CONSTRAINT demo_reject_account
CHECK (statement_date <> DATE '2026-12-01' OR account_id <> 150);
```

```bash
java -jar target/statement-batch-0.0.1-SNAPSHOT.jar statementDate=2026-12-01
```

The second chunk includes account 150. PostgreSQL rejects the write, and the chunk transaction rolls back. Query the business table and the execution records separately:

```sql
SELECT statement_date, count(*) AS statements, max(account_id) AS last_account
FROM daily_statement
GROUP BY statement_date
ORDER BY statement_date;

SELECT job_execution_id, step_execution_id, status,
       read_count, write_count, commit_count, rollback_count
FROM batch_step_execution
ORDER BY step_execution_id;
```

November 30 has 205 statements. December 1 has 100, ending at account 100. The failed step execution stays in the metadata. To watch the restart, put a breakpoint in `JdbcBatchItemWriter.write(...)` and inspect the account ID of the first item in the chunk after removing the demo constraint.

```sql
ALTER TABLE daily_statement DROP CONSTRAINT demo_reject_account;
```

```bash
java -jar target/statement-batch-0.0.1-SNAPSHOT.jar statementDate=2026-12-01
```

At the breakpoint, the first output is for account 101. When the job finishes, December 1 has 205 statements and the metadata has a separate step execution for the restart. Checking the breakpoint matters: the final count alone cannot distinguish a correct resume from a full replay with upserts.

**Key points**
- Startup builds the job and step; launch creates the execution records.
- The reader's in-memory position can be ahead of the last committed checkpoint.
- Inspect both results and metadata; they answer different questions.

## Where It Fails in Production

The important boundary is what PostgreSQL committed, not what the worker last logged. If the connection drops while a commit is in flight, the worker may not know whether the database completed it. Inspect durable state before taking action.

```mermaid
flowchart TD
    A["Chunk submitted"]
    B{"Did PostgreSQL commit?"}
    C["Prior checkpoint remains"]
    D["Rows and checkpoint advance"]
    E["Restart after repair"]
    F["Continue from committed position"]
    A --> B
    B -->|"No"| C --> E
    B -->|"Yes"| D --> F
```
1. `Chunk submitted` means the step has attempted a group of writes and its progress update.
2. `Did PostgreSQL commit?` asks about the database outcome, even if the process did not receive the answer.
3. On `No`, the `Prior checkpoint remains`. `Restart after repair` redoes the uncommitted work once the cause is fixed and the stopped execution is eligible to restart.
4. On `Yes`, `Rows and checkpoint advance` together. `Continue from committed position` means either the running step moves forward or a later eligible restart resumes after that checkpoint.

### Keep Identity and Input Stable

An identifying parameter such as a timestamp or `run.id` can distinguish two instances of the same job. Adding one to the launch parameters after a failure selects a different instance instead of restarting the failed one. These commands illustrate the difference; do not run both as a recovery procedure.

```bash
# Wrong for a restart: run.id adds an identifying parameter.
java -jar target/statement-batch-0.0.1-SNAPSHOT.jar statementDate=2026-12-01 run.id=2

# Right after repairing a failed instance: keep its identifying parameters.
java -jar target/statement-batch-0.0.1-SNAPSHOT.jar statementDate=2026-12-01
```

A good identity does not compensate for a bad read order. Paging by a non-unique column makes it ambiguous which row comes next. Offset-based paging also depends on how many rows precede the offset, which changes if rows disappear. Use a stable unique key within a frozen input. The second query shows the continuation rule used by the example; changing the query alone would not freeze a mutable source.

```sql
SELECT account_id
FROM statement_input
WHERE statement_date = DATE '2026-12-01'
ORDER BY opening_cents               -- Wrong: many rows can share this value.
LIMIT 100 OFFSET 100;

SELECT account_id
FROM statement_input
WHERE statement_date = DATE '2026-12-01'
  AND account_id > 100               -- Right: continue past the committed key.
ORDER BY account_id
LIMIT 100;
```

### Make Replay Safe and Measure the Boundary

An *idempotent* write leaves the same result when repeated with the same input. For this table, replacing the full balance achieves that. A plain insert raises a key violation on replay; an additive update is worse if it succeeds while silently changing the balance. Compare the two conflict actions below.

```sql
INSERT INTO daily_statement (statement_date, account_id, closing_cents)
VALUES (DATE '2026-12-01', 101, 1303)
ON CONFLICT (statement_date, account_id)
DO UPDATE SET closing_cents = daily_statement.closing_cents + EXCLUDED.closing_cents; -- Wrong: adds again.

INSERT INTO daily_statement (statement_date, account_id, closing_cents)
VALUES (DATE '2026-12-01', 101, 1303)
ON CONFLICT (statement_date, account_id)
DO UPDATE SET closing_cents = EXCLUDED.closing_cents; -- Right: replaces with the same result.
```

Larger chunks reduce how often you commit and update metadata, but they also hold a connection for longer, use more memory for items and JDBC parameters, and increase the amount of work lost on rollback. Once writes begin, database locks can remain held until commit. Smaller chunks can make frequent commits and repository updates the bottleneck. Compare chunk duration, database lock waits, and connection-pool wait time under the same load before changing the size.

Distinguish a transient failure, such as a dropped connection, from a deterministic failure, such as the rejected account in the demo. Repeating the same invalid write won't fix it. A process killed mid-run can also leave an execution marked `STARTED` even though no worker remains. Verify the worker is gone and follow your recovery procedure before relaunching; do not bypass the recorded attempt by inventing a new identity.

**Key points**
- Restart with the same identity and an input that still means the same thing.
- Use a stable paging key and write results that tolerate replay.
- Tune chunk size against database pressure and rollback cost, not throughput alone.

## What Spring Batch Is NOT

```mermaid
flowchart LR
    A["Scheduler"] -->|"Starts"| B["Batch worker"]
    B -->|"Commits chunks"| C["PostgreSQL"]
    B -->|"Separate effect"| D["Email service"]
```
1. The `Scheduler` decides when to start the `Batch worker`. It does not record which items committed.
2. The `Batch worker` commits chunks to `PostgreSQL`. The transaction covers the database changes that participate in it.
3. An `Email service` would be a `Separate effect`. The diagram shows a hypothetical call, not something the statement job implements. PostgreSQL cannot undo a message the service accepted.

### A Scheduler

Spring Batch runs a job when asked. A scheduler is the component that chooses when to ask. A scheduled invocation should pass the intended statement date explicitly; a delayed November 30 run should not turn into a December 1 run merely because it starts after midnight. Keep the schedule and the identity of the work separate.

### One Transaction for the Whole Job

A job can fail with valid results already committed. If readers must see either a complete statement set or none at all, do not expose rows just because they exist. One design is to keep the rows private until the run passes reconciliation, then mark the date ready for consumers. That separates transaction size from publication policy.

### Exactly-Once Delivery

A checkpoint protects progress under the transaction assumptions you designed. It does not guarantee that a processor runs once or that an external service sees one request. If you need to notify customers, consider writing an *outbox record*, a database row describing a notification to send, in the same transaction as the related business change. A separate sender can read that record and use a stable deduplication key if the destination supports one. Do not call email from the processor and expect a database rollback to unsend it.

**Key points**
- Scheduling decides when to start; Batch records what happened.
- Committed chunks and permission to publish are separate decisions.
- Database checkpoints do not give external calls exactly-once delivery.

## Putting It All Together

The goal is not simply to get a green run. It is to be able to explain, after a failure, which input the job used, which work committed, and what the next invocation should do.

```mermaid
flowchart LR
    A["Freeze input"] --> B["Choose statementDate"]
    B --> C["Run statementJob"]
    C --> D{"Job status"}
    D -->|"COMPLETED"| E["Reconcile and release"]
    D -->|"FAILED"| F["Repair and restart"]
    F --> C
```
1. `Freeze input` fixes the rows and values for this run and its possible restart.
2. `Choose statementDate` makes the logical work explicit. That identifying parameter, with the job name, selects the instance.
3. `Run statementJob` launches an attempt. The step commits output and progress in bounded groups.
4. `Job status` tells you how the attempt finished. On `COMPLETED`, `Reconcile and release` means verifying the result against the input before making it available to consumers.
5. On `FAILED`, `Repair and restart` means inspecting the recorded attempt, fixing the cause, and returning to `Run statementJob` with the same identity if the instance is eligible. A still-running or uncertain execution is neither branch; inspect it before acting.

For the demo, reconciliation means more than finding 205 target rows. Check that each input account has the expected closing balance. The following query should return no rows after a successful December 1 run:

```sql
SELECT source.account_id
FROM statement_input AS source
LEFT JOIN daily_statement AS result
  ON result.statement_date = source.statement_date
 AND result.account_id = source.account_id
WHERE source.statement_date = DATE '2026-12-01'
  AND result.closing_cents IS DISTINCT FROM
      source.opening_cents + source.activity_cents;
```

The same approach applies to a bulk import: fix the source version, choose the parameters that identify the import, and decide what one committed group means. Then test the path that makes the framework worth using: fail after some work commits, restart the same instance, and verify both the resumed position and the final result.

**Key points**
- Define the restart contract before you pick a chunk size.
- Prove recovery with a failure after a successful commit.
- Reconcile the business result before releasing it to consumers.
