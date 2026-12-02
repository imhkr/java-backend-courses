# Building a Batch Job

At 02:00, an inventory supplier drops a CSV with 180,000 stock counts. Your first importer reads the file into a list and writes it inside one database transaction. At row 174,000, a malformed quantity aborts the import. The database discards the preceding writes, and the morning shift starts with yesterday’s counts.

You switch to writing 200 rows at a time. Now a crash leaves most of the work committed, but your script has no durable record of where it stopped. An operator has to decide whether to replay the file or guess a line number. If the supplier replaced the file before the replay, even the correct line number would point to the wrong record.

The fix starts by giving each immutable delivery an identity and recording progress alongside the database writes. Then you make three separate decisions: retry a temporary database failure, skip a bad record within an explicit budget, and restart a failed run from its last committed progress.

By morning, the operator can tell whether the delivery completed, how many records were skipped, and which input to use if the run stopped. The importer no longer depends on someone remembering what happened at 02:00.

**A restartable Spring Batch job is a named workflow that records committed progress for a specific input so a failed run can resume, with explicit rules for retrying temporary failures and skipping bad records.**

## Design the Import Around the Delivery

A *job* is the named workflow: `stockImport`. A *step* is a unit of work inside it: `loadStock`. This job needs one step to read CSV records, validate them, and publish accepted stock counts to PostgreSQL. Adding a second step would make sense if, for example, publication had to wait for a separate file-wide reconciliation.

A *job parameter* is a named input supplied at launch. An *identifying parameter* contributes to the identity of a *job instance*. Here, the job name and the identifying `input` parameter select one instance. Set `input` to an absolute path in a staging area where a delivered file is never overwritten. A *job execution* is one attempt to run that instance; a failed attempt and its restart have different execution IDs.

A *chunk* is the group of input items handled before a commit. A *transaction* makes a group of database changes succeed or fail together. A *checkpoint* is the saved position a restart uses. For this step, writing stock rows and advancing the checkpoint share a transaction because the batch metadata and the stock table use the same PostgreSQL data source and transaction manager.

```mermaid
flowchart LR
    A["Immutable delivery"] --> B["Job instance"]
    B --> C["Job execution"]
    C --> D["Load stock step"]
    D --> E["Commit stock and checkpoint"]
    E -->|"EOF not yet observed"| D
    E -->|"EOF observed; final commit succeeded"| F["Complete execution"]
```
1. **Immutable delivery** supplies the `input` path. Keep the file available and unchanged until the job is no longer eligible for restart.
2. **Job instance** combines that identifying path with the job name. It represents the delivery, not the current process.
3. **Job execution** records one attempt to run the instance, so an operator can distinguish the initial failure from a later restart.
4. **Load stock step** reads, processes, and writes items in chunks without holding the whole file in memory.
5. **Commit stock and checkpoint** makes accepted stock changes and saved progress durable together. If the reader has not seen EOF, the step continues reading. The next read may discover EOF without returning another item.
6. On the success path, once EOF is observed and the final commit succeeds, **Complete execution** records a successful attempt. A successful attempt can still contain skips.

This supplier contract says each accepted row is an absolute stock count, not a quantity to add. That distinction makes a replay of the same row safe at the table level: writing `12` twice still leaves `12`. It does not make an old delivery safe to publish after a new one. For this example, schedule deliveries for a supplier in order and do not run two of them concurrently.

The CSV contract also requires at most one row per supplier and SKU. The import does not enforce that file-wide rule. If a supplier cannot guarantee it, validate the delivery before publication or load it into a staging table with a uniqueness constraint. An upsert alone would quietly let a later row replace an earlier one.

**Key points**
- A job instance identifies a delivery; a job execution identifies an attempt.
- A restart needs the same identifying parameters and the same input bytes.
- Each successful chunk commits its own work and advances the checkpoint. The step does not guarantee a single atomic commit for the whole delivery.

## Build the CSV-to-PostgreSQL Job

Use the Spring Boot 4.2.0 dependency management and Java 25. Include `org.springframework.boot:spring-boot-starter-batch-jdbc` for the JDBC-backed batch setup and `org.postgresql:postgresql` at runtime. Put the application class in `com.example.stockbatch` or a parent package so Boot discovers the job configuration. The example uses Boot’s batch setup; it does not add `@EnableBatchProcessing` to take over that configuration.

For a disposable local database, let Boot initialize the Spring Batch tables. These tables hold job and step executions and their saved state; they do not include your application’s stock table. Create that separately using the SQL below. In a deployed environment, use migrations for both sets of tables and turn off automatic batch schema initialization.

```yaml
spring:
  main:
    web-application-type: none
  datasource:
    url: jdbc:postgresql://localhost:5432/inventory
    username: inventory
    password: ${INVENTORY_DB_PASSWORD}
  batch:
    job:
      name: stockImport
    jdbc:
      initialize-schema: always
```

```sql
CREATE TABLE supplier_stock (
    supplier_code text NOT NULL,
    sku text NOT NULL,
    quantity integer NOT NULL CHECK (quantity >= 0),
    PRIMARY KEY (supplier_code, sku)
);
```

The sample file begins with a header. The third physical line is structurally readable, but its negative quantity violates a business rule. The fourth line has the wrong number of fields. They exercise two different skip paths.

```csv
supplier_code,sku,quantity
northwind,HAMMER-01,12
northwind,DRILL-02,-4
northwind,SAW-03
northwind,TAPE-04,25
```

A *reader* turns input into items; this reader returns a `StockLine` with three strings. A *processor* validates an item and maps it to the type the writer accepts. A *writer* sends accepted items to the destination. Keep parsing and business validation separate so a missing column is distinguishable from an invalid quantity.

```mermaid
flowchart LR
    A["CSV line"] --> B["Reader"]
    B -->|"Three fields"| C["Processor"]
    B -->|"Malformed line"| F["Skip policy"]
    C -->|"Valid stock row"| D["Writer"]
    C -->|"Invalid stock row"| F
    D --> E["Supplier stock table"]
```
1. **CSV line** is the current input record. The header is consumed before data records reach the **Reader**’s mapping logic.
2. **Reader** tokenizes the line. **Three fields** become a `StockLine` for the **Processor**; a **Malformed line** raises a parse exception that the **Skip policy** can classify.
3. **Processor** normalizes and validates the fields. A **Valid stock row** becomes a `StockRow` for the **Writer**. An **Invalid stock row** raises a business exception that goes to the **Skip policy**.
4. **Writer** binds accepted `StockRow` values to SQL parameters and upserts them into the **Supplier stock table** inside the current transaction.
5. **Skip policy** permits only the configured exception types and only within the step’s skip budget. A disallowed error stops the step instead of silently discarding input.

The input path is needed only when the step runs. `@StepScope` gives the reader a target instance per step execution and lets Spring resolve the `input` parameter at that point. The reader’s name is also part of its saved-state keys, so treat it as part of the restart contract.

```java
package com.example.stockbatch;

import org.springframework.batch.core.configuration.annotation.StepScope;
import org.springframework.batch.infrastructure.item.file.FlatFileItemReader;
import org.springframework.batch.infrastructure.item.file.builder.FlatFileItemReaderBuilder;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.io.FileSystemResource;

@Configuration(proxyBeanMethods = false)
public class StockInputConfiguration {

    @Bean
    @StepScope
    FlatFileItemReader<StockLine> stockReader(
            @Value("#{jobParameters['input']}") String input) {
        return new FlatFileItemReaderBuilder<StockLine>()
                .name("supplierStockCsv")
                .resource(new FileSystemResource(input))
                .linesToSkip(1) // Consume the header, not the first data record.
                .delimited()
                .names("supplier_code", "sku", "quantity")
                .fieldSetMapper(fields -> new StockLine(
                        fields.readString("supplier_code"),
                        fields.readString("sku"),
                        fields.readString("quantity")))
                .build();
    }
}

record StockLine(String supplierCode, String sku, String quantity) {}

record StockRow(String supplierCode, String sku, int quantity) {}

final class InvalidStockRowException extends RuntimeException {

    InvalidStockRowException(String message) {
        super(message);
    }

    InvalidStockRowException(String message, Throwable cause) {
        super(message, cause);
    }
}
```

A *skip* leaves a record unapplied and lets the step continue. A *retry* attempts work again after a failure without requiring an operator to launch another execution. Here, malformed lines and invalid stock rows are skippable. A database lock-acquisition failure is retryable. They are not interchangeable: rereading `-4` will not make it valid, and dropping a valid row because a lock was busy would leave the stock count wrong.

The step uses the Spring Batch 6 chunk builder. The writer binds named SQL parameters from a `MapSqlParameterSource`, avoiding any assumption about how bean-property access handles a Java record. The intended transaction manager here is Boot’s JDBC transaction manager for the same `DataSource` that backs the repository.

```java
package com.example.stockbatch;

import javax.sql.DataSource;

import org.springframework.batch.core.job.Job;
import org.springframework.batch.core.job.builder.JobBuilder;
import org.springframework.batch.core.repository.JobRepository;
import org.springframework.batch.core.step.Step;
import org.springframework.batch.core.step.builder.StepBuilder;
import org.springframework.batch.infrastructure.item.ItemProcessor;
import org.springframework.batch.infrastructure.item.database.JdbcBatchItemWriter;
import org.springframework.batch.infrastructure.item.database.builder.JdbcBatchItemWriterBuilder;
import org.springframework.batch.infrastructure.item.file.FlatFileItemReader;
import org.springframework.batch.infrastructure.item.file.FlatFileParseException;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.transaction.PlatformTransactionManager;

@Configuration(proxyBeanMethods = false)
public class StockImportConfiguration {

    @Bean
    ItemProcessor<StockLine, StockRow> stockProcessor() {
        return line -> {
            String supplier = line.supplierCode().strip();
            String sku = line.sku().strip();
            if (supplier.isEmpty() || sku.isEmpty()) {
                throw new InvalidStockRowException("Supplier and SKU are required");
            }

            int quantity;
            try {
                quantity = Integer.parseInt(line.quantity().strip());
            } catch (NumberFormatException exception) {
                throw new InvalidStockRowException("Quantity must be an integer", exception);
            }

            if (quantity < 0) {
                throw new InvalidStockRowException("Quantity must be non-negative");
            }

            return new StockRow(supplier, sku, quantity);
        };
    }

    @Bean
    JdbcBatchItemWriter<StockRow> stockWriter(DataSource dataSource) {
        return new JdbcBatchItemWriterBuilder<StockRow>()
                .dataSource(dataSource)
                .sql("""
                        INSERT INTO supplier_stock (supplier_code, sku, quantity)
                        VALUES (:supplier, :sku, :quantity)
                        ON CONFLICT (supplier_code, sku)
                        DO UPDATE SET quantity = EXCLUDED.quantity
                        """)
                .itemSqlParameterSourceProvider(row -> new MapSqlParameterSource()
                        .addValue("supplier", row.supplierCode())
                        .addValue("sku", row.sku())
                        .addValue("quantity", row.quantity()))
                .build();
    }

    @Bean
    Step loadStock(
            JobRepository repository,
            PlatformTransactionManager transactionManager,
            FlatFileItemReader<StockLine> stockReader,
            ItemProcessor<StockLine, StockRow> stockProcessor,
            JdbcBatchItemWriter<StockRow> stockWriter) {
        return new StepBuilder("loadStock", repository)
                .<StockLine, StockRow>chunk(200)
                .transactionManager(transactionManager)
                .reader(stockReader)
                .processor(stockProcessor)
                .writer(stockWriter)
                .faultTolerant()
                .skipPolicy((failure, skipCount) -> skipCount < 10
                        && (failure instanceof FlatFileParseException
                                || failure instanceof InvalidStockRowException))
                .retryPolicy(org.springframework.core.retry.RetryPolicy.builder()
                        .includes(CannotAcquireLockException.class)
                        .maxRetries(2)
                        .build())
                .build();
    }

    @Bean
    Job stockImport(JobRepository repository, Step loadStock) {
        return new JobBuilder("stockImport", repository)
                .start(loadStock)
                .build();
    }
}
```

`javax.sql.DataSource` is a Java SE API, not a legacy Java EE import. It remains in `javax.sql`.

Boot launches the selected job at startup. Pass `input` as a non-option argument; `--input=...` would be a Boot option rather than a job parameter. The simple `name=value` form creates an identifying string parameter.

```bash
java -jar target/stock-import.jar \
  input=/srv/imports/northwind/2026-11-30/stock.csv
```

With an otherwise empty `supplier_stock` table, the sample leaves `HAMMER-01` at `12` and `TAPE-04` at `25`. The step has one process skip and one read skip. The quantity error reaches the processor, while the missing field is rejected before a `StockLine` is returned. The job can finish with `COMPLETED` despite both rejects.

**Key points**
- Bind delivery-specific input to a step-scoped reader, not to an application-wide file handle.
- Write absolute stock counts with a primary key that matches the business identity.
- Classify errors narrowly: bad records can be skipped; eligible lock failures can be retried.

## Under the Hood

At startup, Spring constructs the job, step, processor, and writer configuration. The reader injected into the step is a *scoped proxy*: an object that forwards calls to a reader tied to the current step execution. Startup can therefore configure the step without opening the file or resolving `input` in an execution that does not yet exist.

Boot’s `JobLauncherApplicationRunner` converts non-option launch arguments into `JobParameters` and delegates execution to Spring Batch’s `JobOperator`. Before running the job, the operator uses the JDBC-backed `JobRepository` to resolve the instance by job name and identifying parameters and to record an execution. An eligible restart gets a new execution for the existing instance. Repeating the same identifying parameters does not rerun a completed instance.

```mermaid
sequenceDiagram
    participant Boot as Boot runner
    participant Operator as JobOperator
    participant Job as Job
    participant Repo as JobRepository
    participant Step as Step
    participant CSV as Reader
    participant DB as PostgreSQL
    Boot->>Operator: Request job execution
    Operator->>Repo: Resolve instance and record execution
    Operator->>Job: Run the recorded execution
    Job->>Step: Execute loadStock
    Step->>CSV: Open with step context (restored on restart)
    loop Successful chunk path
        Step->>DB: Begin transaction through transaction manager
        Step->>CSV: Read input items
        Step->>Step: Process input items
        Step->>DB: Writer upserts accepted rows
        Step->>CSV: Contribute reader position to step context
        Step->>Repo: Persist context and counts
        Repo->>DB: Update batch metadata in the same transaction
        Step->>DB: Commit transaction
    end
    Step->>CSV: Close input
    Job->>Repo: Persist final job status
```
1. The **Boot runner** requests execution. **JobOperator** uses **JobRepository** to resolve the instance and record the attempt before running the job.
2. The **Job** starts **Step** for the recorded execution.
3. **Step** opens **Reader** with the step’s `ExecutionContext`. On restart, the restored context gives the reader its saved position before it delivers new records.
4. On the **Successful chunk path**, **Step** begins a transaction through its transaction manager, reads items, and processes them on the step thread.
5. **Step** calls the writer to batch the accepted upserts. The diagram omits the rollback and retry path.
6. **Reader** contributes its current position to the in-memory context. **JobRepository** persists the context and step counts in the same PostgreSQL transaction as the stock writes.
7. The commit makes both the stock changes and their checkpoint durable.
8. **Step** closes **Reader**. After the step returns, the **Job** records its final status through **JobRepository**. These lifecycle operations are not another stock chunk.

The reader implements `ItemStream`, the contract for opening a resource, contributing restart state, and closing it. Its `open`, `update`, and `close` methods are distinct from `read`. `FlatFileItemReader` opens a buffered text reader and maps records as they are requested. It stores a count-based position, not a byte offset into the CSV. On restart it opens the file again and advances to the saved position, so restarting near the end of a large delivery still costs file I/O.

Inside a chunk, Spring Batch holds input and processed output in memory. The `ItemProcessor` runs on the same thread as the reader and writer in this job. `JdbcBatchItemWriter` uses `NamedParameterJdbcTemplate` for the named-parameter batch update. Spring’s JDBC transaction manager binds the connection to the thread, so the writer and the repository can participate in the same transaction. They do not each commit independently.

Now suppose chunk one commits, then PostgreSQL rejects a statement in chunk two. The second chunk’s stock changes and checkpoint updates cannot become durable independently in the configuration shown. If the exception qualifies for retry, the framework can attempt work again. Do not assume that it reruns only the last SQL statement: a failure can roll back the chunk, and processing or writing may be invoked again. This is why the processor only transforms data and the writer only performs transactional database work.

If retry is exhausted and the failure is not skippable, the execution fails. On a later restart, the repository supplies state from the earlier execution of `loadStock`. The reader resumes from the last committed checkpoint, not from the last row printed in an application log. A record can have been read, validated, or sent to PostgreSQL without being committed.

A hard kill is a different failure mode. PostgreSQL can roll back the disconnected transaction, but Spring Batch may never get a chance to mark the execution `FAILED`. The repository can still show it as running, and a launch with the same parameters can be rejected. First prove the old process cannot resume and reconcile the stale execution under an operator runbook. Do not blindly rewrite metadata or start a second writer.

### See It Yourself

In a local run, put a breakpoint in `FlatFileItemReader.doRead` to watch a read and another in `JdbcBatchItemWriter.write` to see the writer receive a chunk. Set `org.springframework.jdbc.support.JdbcTransactionManager` to `DEBUG` to see JDBC transaction boundaries with Boot’s JDBC transaction manager. If you instantiate `DataSourceTransactionManager` instead, set `org.springframework.jdbc.datasource.DataSourceTransactionManager` to `DEBUG`.

Then use the repository tables to distinguish a committed execution from what you saw in the debugger. Query the step counts and statuses for the same instance across attempts:

```sql
SELECT execution.job_instance_id,
       execution.job_execution_id,
       execution.status AS job_status,
       step.status AS step_status,
       step.commit_count,
       step.read_count,
       step.write_count,
       step.read_skip_count,
       step.process_skip_count,
       step.write_skip_count,
       step.rollback_count
FROM batch_job_execution AS execution
JOIN batch_step_execution AS step
  ON step.job_execution_id = execution.job_execution_id
WHERE step.step_name = 'loadStock'
ORDER BY execution.job_execution_id DESC;
```

For a restart exercise, use a clean database and a file with 401 valid, unique records. In a debugger, throw an unchecked exception from the processor on record 251 for the first attempt only. The first 200 rows should remain committed. Remove the failure and launch again with the exact same `input` value. Check that both executions share a job instance ID and that the final database contains all 401 stock rows. Counts belong to an execution; the second execution’s `write_count` is not the total for the delivery.

**Key points**
- Startup builds the workflow; step execution opens the file and resolves its parameters.
- The checkpoint describes committed progress, not the reader’s latest in-memory position.
- A crash can leave a stale running execution even when PostgreSQL has rolled back the open transaction.

## Make Restart, Skip, and Retry Operational

Treat restart as an operator action, not as a new input version. A newly added identifying parameter changes the job instance. That starts the step with a fresh context even if the path still points to the same file.

```bash
# Wrong for a restart: this new identifying parameter creates another instance.
java -jar target/stock-import.jar \
  input=/srv/imports/northwind/2026-11-30/stock.csv run=2

# Right for a restart: repeat the original identifying parameters.
java -jar target/stock-import.jar \
  input=/srv/imports/northwind/2026-11-30/stock.csv
```

Conversely, if the supplier sends a corrected delivery, publish it to a new immutable staging path and deliberately start a new instance. Replacing the contents at the old path changes the meaning of the stored reader position. Retain the input, its checksum, and the launch parameters together. Comparing the checksum before a restart is a useful input-integrity guard; the sample job does not implement it.

```mermaid
flowchart TD
    A["Item operation fails"] --> B["Retryable failure"]
    A --> C["Skippable failure"]
    A --> D["Neither retryable nor skippable"]
    B -->|"Attempt succeeds"| E["Continue chunk work"]
    B -->|"Attempts exhausted"| G["Fail execution"]
    C -->|"Budget available"| F["Discard record and count skip"]
    C -->|"Budget exhausted"| G
    F --> E
    D --> G
    I["CSV missing when reader opens"] --> G
    G --> H["Fix cause before restart"]
```
1. When an **Item operation fails**, the configured policies classify the failure, not the subsystem that produced it.
2. **Retryable failure** is the configured lock-acquisition exception. If an **Attempt succeeds**, **Continue chunk work**. If **Attempts exhausted**, **Fail execution**, because this exception is not skippable here.
3. **Skippable failure** is a configured parse or validation exception. If **Budget available**, **Discard record and count skip**, then **Continue chunk work**. If **Budget exhausted**, **Fail execution**.
4. An item failure that is **Neither retryable nor skippable**, such as a SQL programming error in the writer, fails the execution. A **CSV missing when reader opens** also fails the execution, but does not go through item skip or retry classification.
5. **Fix cause before restart** means diagnose the failure, confirm that no earlier execution is still writing, and use the original input and identifying parameters when the instance is eligible.

The checkpoint limits what a restart redoes, not what a retry can repeat. Do not put email, a partner API call, or nontransactional file output in the processor. If a chunk rolls back, PostgreSQL can undo the stock writes but cannot recall an email. When a stock change must produce an external event, write an *outbox* record—a durable event row—in the same transaction and publish it separately with duplicate handling.

A skip budget is local to the step execution, not a lifetime cap on a delivery across restarts. The metadata gives counts, not a business reject report. If the morning shift needs to reconcile every rejected row, persist a reject record keyed by delivery and a stable record reference. Include the reason and enough information to find the original record, but avoid routinely logging entire source lines. Operators need both the count and the ability to act on it.

Tune the chunk size with the database under representative load. At 200 items, the transaction holds locks until up to 200 accepted changes and the checkpoint are ready to commit. A much larger chunk can reduce transaction overhead but prolong locks, occupy a pooled connection for longer, and increase the amount of work to repeat on rollback. A much smaller chunk calls the repository and commits more often. Compare transaction duration, rollback count, and connection use rather than tuning only for rows per second.

Retry is not a capacity fix. Many importers immediately retrying a contended database can keep it contended. First check for overlapping deliveries, conflicting writers, and long transactions. If the database is unavailable for longer than a short retry window, a failed execution and a controlled restart are preferable to keeping a worker busy. Confirm the exception class emitted by your driver and Spring’s SQL exception translation before broadening the rule.

**Key points**
- Reuse identifying parameters on restart; use a new immutable input for a new delivery.
- Treat successful completion with skips as a result that needs reconciliation.
- Tune commits and retries using transaction and contention data, not just throughput.

## What a Restartable Batch Job Is NOT

```mermaid
flowchart LR
    A["Delivery attempt"] --> B["Committed prefix"]
    A --> C["Uncommitted work"]
    B --> D["Keep on restart"]
    C --> E["Re-read on restart"]
```
1. **Delivery attempt** can fail after it has already completed some transactions.
2. **Committed prefix** contains progress covered by successful chunk commits, including the positions of skipped records in that prefix. **Keep on restart** means relying on that progress rather than starting at record one.
3. **Uncommitted work** may already have reached the processor or writer. **Re-read on restart** means the reader resumes from the saved boundary and reads that part again, assuming the execution is eligible and the input is unchanged.

### Not an all-or-nothing file import

Each chunk is atomic; the file is not. A dashboard querying `supplier_stock` during the import can see some new counts and some old counts. If that mix is unacceptable, use chunks to load delivery-scoped staging rows, then validate the complete staging set and publish it in a separate database transaction. Restartability makes the load recoverable; it does not decide when consumers should see a delivery.

### Not exactly-once execution of Java code

The database can commit an accepted change and its checkpoint together, but the same Java processor call can happen more than once. The upsert in this lesson tolerates replay of the same absolute count. A delta such as `quantity = supplier_stock.quantity + EXCLUDED.quantity` does not tolerate duplicate delivery or an intentional full replay. If the source sends deltas, design an explicit event identity and deduplication rule.

### Not a scheduler or a repair tool

The job handles an execution after something launches it; it does not discover the supplier file or prevent your scheduler from starting unrelated instances at the same time. It also does not fix a bad CSV. If the header is wrong or every quantity uses a different unit, stop the import and resolve the delivery contract. A higher skip limit could make an unusable delivery look successful.

**Key points**
- Chunk atomicity does not provide atomic publication of a whole file.
- Repeatable Java calls require side effects that are transactional or safe to repeat.
- Scheduling, input validation, and source correction remain separate responsibilities.

## Putting It All Together

Stage each file under an immutable path, then launch `stockImport` with that path as its identifying `input`. Let the single-threaded step read records, validate them, and upsert accepted counts in chunks. Check the repository outcome after every launch. A morning report distinguishes a completed delivery with no committed rejects, a completed delivery with rejects to reconcile, and a failed or stale execution. It checks the instance’s history, not just the latest attempt’s skip counts.

```mermaid
flowchart TD
    A["Stage immutable CSV"] --> B["Launch stockImport"]
    B -->|"Execution created"| C["Inspect instance history"]
    C -->|"Completed; no committed rejects across attempts"| D["Accept delivery"]
    C -->|"Completed; committed rejects to reconcile"| E["Reconcile rejects"]
    C -->|"Failed or stale"| F["Diagnose execution"]
    F -->|"Eligible after repair"| G["Restart same instance"]
    G --> C
```
1. **Stage immutable CSV** preserves the exact bytes and path the reader will need for both the first attempt and any restart.
2. **Launch stockImport** requests an execution for the instance identified by the path.
3. **Inspect instance history** checks the latest status and accounts for rejects from committed work across attempts. Accept a completed delivery with no such rejects; otherwise reconcile its rejects before treating it as clean. Use durable reject records if operators need exact per-record reconciliation.
4. **Failed or stale** leads to **Diagnose execution**. Identify the error and verify that an earlier attempt is not still running before doing anything that could create another writer.
5. **Eligible after repair** leads to **Restart same instance** with the original path and identifying parameters. Return to **Inspect instance history** because the restart has its own outcome and does not erase earlier rejects.

For the sample CSV, verify the business result as well as the metadata. The step can report two writes, but only a query against the destination proves which quantities are visible to the application:

```sql
SELECT sku, quantity
FROM supplier_stock
WHERE supplier_code = 'northwind'
ORDER BY sku;
```

With the sample as the only delivery, expect `HAMMER-01` at `12` and `TAPE-04` at `25`. Verify one read skip, one process skip, and no write skips. For an acceptance test of the skip limit, use eleven invalid records in one execution and verify that the job fails rather than reporting eleven accepted skips. For restart, fail after a known commit, rerun with the same input, and verify both the metadata identity and the destination rows.

Before scheduling the first production run, decide who owns each outcome. A malformed record belongs with the supplier or data operations team. A lock failure belongs with whoever can inspect overlapping writers. A stale execution belongs with the operator who can prove the previous process is gone. The job makes these outcomes observable; the runbook tells people what to do about them.

**Key points**
- Verify both the destination rows and the execution metadata.
- Exercise a skip, a skip-limit failure, and a restart after a committed chunk before deployment.
- Preserve the input and the execution history for as long as a restart or reconciliation is required.
