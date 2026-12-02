# Scheduling Jobs

Your application issues download links that expire after 15 minutes. The download endpoint already checks the expiration time, so an old link stops working on time. But nobody needs to open an expired link, so its database row can sit there indefinitely.

Your first fix is to delete expired rows whenever someone requests a new link. It works on a quiet day. After a weekend with little traffic, the first customer on Monday pays for the accumulated cleanup before getting a link.

Move the deletion out of the request. Let a background method remove at most 500 expired rows, then wait 30 seconds before trying again. Requests still check expiration for themselves, and a slow cleanup attempt doesn't cause the next attempt to start as soon as the current one finishes.

When the application is down for two minutes, you don't need four makeup runs. The database still holds the expired rows. The next attempt can find them using the same query it always uses.

**A scheduled job is work that an application invokes according to a timing rule rather than in response to a user request.**

## Choose a Schedule

Pick the timing rule by asking what should happen when a run takes longer than expected. A rule that looks right when the job takes one second can put constant pressure on your database when the job takes 40 seconds.

```mermaid
flowchart TD
    Question["Which time matters?"]
    Question -->|"Time since completion"| Delay["Fixed delay"]
    Question -->|"Spacing between planned starts"| Rate["Fixed rate"]
    Question -->|"A time on the calendar"| Cron["Cron"]
```
1. **Which time matters?** Decide whether the next attempt depends on when the last attempt finished, when it was supposed to start, or what time the calendar shows.
2. **Fixed delay** waits a set duration after an attempt finishes. Use it when the gap gives a database or another dependency time to recover.
3. **Fixed rate** spaces the *planned* start times evenly. Use it when the cadence matters more than a pause after each run.
4. **Cron** matches times on a calendar. Use it for rules such as “02:15 UTC every day,” not to express a rest period after work.

Suppose an attempt begins at second 0, runs for 40 seconds, and has a 30-second interval. With **fixed delay**, the next attempt is eligible at second 70. With **fixed rate**, the planned start at second 30 is already late when the first attempt finishes. With the pooled scheduler used in this lesson, the same fixed-rate registration does not run concurrently with itself, but its next attempt can start as soon as the first one ends. Neither rule guarantees an exact start time: a due task still needs an available thread.

That difference makes fixed rate the wrong choice for this cleanup. It doesn't give PostgreSQL the 30-second pause you intended. The following examples are not registered as Spring beans, so you can keep them in the project without adding two more cleanup schedules. A Spring bean is an object managed by the application context, the container that creates and connects your application components.

```java
package com.example.scheduling;

import org.springframework.scheduling.annotation.Scheduled;

class FixedRateCleanupExample {

    private final DownloadLinkStore store;

    FixedRateCleanupExample(DownloadLinkStore store) {
        this.store = store;
    }

    @Scheduled(fixedRateString = "PT30S") // Wrong if you need a pause after each run.
    public void purgeExpiredLinks() {
        store.deleteExpiredBatch(500);
    }
}

class DailyCleanupExample {

    private final DownloadLinkStore store;

    DailyCleanupExample(DownloadLinkStore store) {
        this.store = store;
    }

    @Scheduled(cron = "0 15 2 * * *", zone = "UTC") // Match 02:15 on the UTC calendar.
    public void purgeExpiredLinks() {
        store.deleteExpiredBatch(500);
    }
}
```

`PT30S` is an ISO-8601 duration meaning 30 seconds. A Spring cron expression has six fields: second, minute, hour, day of month, month, and day of week. Here the three `*` fields accept every value, so the expression matches 02:15:00 each day. A daily pass might suit a low-volume table; one pass limited to 500 rows won't keep up with a table that gains thousands of expired rows a day.

Use an explicit time zone for a calendar rule. UTC makes the rule independent of the machine's local time. If the requirement is instead “02:15 in the store's local time,” use that region's time zone and test the rule across daylight-saving transitions. Decide what the business wants when a local time is missing or repeated before choosing how to run the job.

**Key points**
- Fixed delay leaves a gap after completion; fixed rate does not.
- The timing rule tells you when work is eligible, not when a thread will actually start it.
- Use cron for a calendar requirement and specify the time zone explicitly.

## Build the Cleanup Job

Start with a Spring Boot 4.2.0 project on Java 25. Add `org.springframework.boot:spring-boot-starter-jdbc` and the runtime dependency `org.postgresql:postgresql`, using Boot's dependency management. No web starter is required. This application can run as a worker: a process that does background work without serving HTTP requests.

Create the table before starting the worker. This schema shows only the columns the example needs. The expiration time is set when a link is issued and isn't edited later.

```sql
CREATE TABLE download_link (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    expires_at timestamptz NOT NULL
);

CREATE INDEX download_link_expiry_idx
    ON download_link (expires_at, id);
```

The index puts rows in expiration order, with `id` breaking ties. This gives PostgreSQL an access path for finding the oldest eligible rows without first sorting the whole table. It also costs storage and maintenance on writes, so the index has a purpose beyond making this example convenient: it supports the actual order in which you want to drain the backlog.

Enable annotation-driven scheduling with `@EnableScheduling`. A scheduler turns a timing rule into work a thread can execute. Declare a `ThreadPoolTaskScheduler` so the thread count and names are explicit. Two threads let a second, independent scheduled task run while one is busy; they do not split this cleanup job across two threads.

```java
package com.example.scheduling;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

@SpringBootApplication
@EnableScheduling
public class CleanupApplication {

    public static void main(String[] args) {
        SpringApplication.run(CleanupApplication.class, args);
    }

    @Bean
    ThreadPoolTaskScheduler taskScheduler() {
        var scheduler = new ThreadPoolTaskScheduler();
        scheduler.setPoolSize(2);
        scheduler.setThreadNamePrefix("cleanup-");
        return scheduler;
    }
}
```

Put timing and connection settings in `application.yml`. The first delay is measured from schedule registration. It is not a check that the database is reachable or the schema is ready.

```yaml
spring:
  datasource:
    url: "${DB_URL}"
    username: "${DB_USER}"
    password: "${DB_PASSWORD}"
    hikari:
      connection-timeout: 3000

jobs:
  download-link-cleanup:
    initial-delay: "PT5S"
    delay: "PT30S"
```

The job controls when to ask for a batch. The store controls how to delete it. Keeping those roles separate lets another caller request the same bounded operation without giving it a second schedule.

```java
package com.example.scheduling;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class DownloadLinkCleanupJob {

    private static final Logger LOGGER =
            LoggerFactory.getLogger(DownloadLinkCleanupJob.class);
    private static final int BATCH_SIZE = 500;

    private final DownloadLinkStore store;

    public DownloadLinkCleanupJob(DownloadLinkStore store) {
        this.store = store;
    }

    @Scheduled(
            initialDelayString = "${jobs.download-link-cleanup.initial-delay}",
            fixedDelayString = "${jobs.download-link-cleanup.delay}") // Wait after completion.
    public void purgeExpiredLinks() {
        int deleted = store.deleteExpiredBatch(BATCH_SIZE);
        LOGGER.info("Deleted {} expired download links", deleted);
    }
}
```

`JdbcTemplate` is Spring's helper for executing SQL through Java Database Connectivity, or JDBC. The store gives it one statement. That statement selects a limited set of expired rows, locks them so another cleanup attempt can't claim them at the same time, and deletes the selected rows. `SKIP LOCKED` tells PostgreSQL to pass over candidate rows it can't lock immediately.

```java
package com.example.scheduling;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

@Repository
public class DownloadLinkStore {

    private static final String DELETE_EXPIRED_BATCH = """
            WITH expired AS (
                SELECT id
                FROM download_link
                WHERE expires_at <= statement_timestamp()
                ORDER BY expires_at, id
                LIMIT ?
                FOR UPDATE SKIP LOCKED
            )
            DELETE FROM download_link AS link
            USING expired
            WHERE link.id = expired.id
            """;

    private final JdbcTemplate jdbcTemplate;

    public DownloadLinkStore(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    public int deleteExpiredBatch(int limit) {
        return jdbcTemplate.update(DELETE_EXPIRED_BATCH, limit);
    }
}
```

```mermaid
flowchart LR
    Timer["Cleanup timer"] --> Job["DownloadLinkCleanupJob"]
    Job --> Store["DownloadLinkStore"]
    Store --> Db["PostgreSQL"]
    Db -->|"Deleted row count"| Store
    Store -->|"Batch count"| Job
```
1. **Cleanup timer** invokes **DownloadLinkCleanupJob** when the attempt is due and a scheduler thread can run it.
2. **DownloadLinkCleanupJob** asks **DownloadLinkStore** to delete one batch of at most 500 rows. It does not loop until the table is clear.
3. **DownloadLinkStore** issues one statement to **PostgreSQL**. Selecting and deleting in the same statement keeps the locks in place between those two operations.
4. **PostgreSQL** reports the deleted row count to **DownloadLinkStore** through JDBC. The number can be zero.
5. **DownloadLinkStore** returns the batch count to **DownloadLinkCleanupJob**, which logs it and returns. The fixed delay begins after the attempt finishes.

`statement_timestamp()` is PostgreSQL's time at the start of the statement. Every candidate in the batch is compared with the same cutoff. The worker doesn't send its machine's current time to the database, so a clock difference between application instances won't make them disagree about the cutoff for a given statement.

With the default JDBC auto-commit behavior and no surrounding transaction, the statement is one database transaction. You don't need `@Transactional` to keep the selection and deletion together here. If you split this into a select followed by a separate delete, you would have to preserve that guarantee yourself.

**Key points**
- `@EnableScheduling` enables discovery of `@Scheduled` methods on Spring beans.
- Keep the timing rule separate from the operation that changes data.
- Select, lock, and delete the bounded batch in one statement.

## Under the Hood

A method annotation is metadata. It doesn't spawn a thread, and the scheduler doesn't scan for annotations on every tick. Spring discovers the method during startup, turns it into a runnable task, and registers it with a scheduler. After that, the executor only needs to know what to run and when it's next eligible.

```mermaid
sequenceDiagram
    participant P as Processor
    participant R as Registrar
    participant S as Scheduler
    participant W as Worker
    participant J as Job
    Note over P,R: Bean initialization
    P->>R: Register fixed delay task
    Note over P,R: Context refreshed
    P->>R: Activate schedules
    R->>S: Schedule with fixed delay
    W->>S: Take due task from delay queue
    W->>J: Invoke purgeExpiredLinks
    J-->>W: Return after SQL
    W->>S: Requeue for next run
```
1. During **Bean initialization**, **Processor** finds the annotated method on the initialized job bean. It gives **Registrar** a runnable and the timing details, not a request to execute the method immediately.
2. At **Context refreshed**, **Processor** activates **Registrar**. The job and its dependencies are already wired.
3. **Registrar** passes the task to **Scheduler**, with a first eligible time five seconds away and a delay of 30 seconds between completion and the next eligible time.
4. When the task becomes eligible, a **Worker** can take it from **Scheduler**. If both scheduler threads are busy, it waits.
5. **Worker** calls `purgeExpiredLinks` on **Job** through Spring's runnable wrapper. This is a synchronous call on the scheduler thread.
6. **Job** returns to **Worker** after the SQL completes and the row count is logged. There is no separate completion signal from a second executor.
7. On **Worker**, the periodic task calculates its next eligible time and puts itself back into **Scheduler**'s queue. Nothing runs for this registration during the delay.

### Startup: From Annotation to Queue Entry

`@EnableScheduling` imports `SchedulingConfiguration`, which registers `ScheduledAnnotationBeanPostProcessor`. A bean post-processor is a Spring callback that can inspect or wrap beans as the container creates them. In `postProcessAfterInitialization`, this processor inspects eligible beans for `@Scheduled` methods. It identifies `purgeExpiredLinks` as a synchronous, no-argument method and creates a `ScheduledMethodRunnable` that holds the target bean and the method to call.

The processor resolves the `${...}` placeholders and parses the two durations as it processes the annotation. It gives a `FixedDelayTask` to `ScheduledTaskRegistrar`. At this point the registrar can hold the definition without running it. This separates discovering work on individual beans from activating schedules once the application context has finished creating its regular singleton beans.

On `ContextRefreshedEvent`, the processor finishes registration by installing a `TaskSchedulerRouter` on the registrar and triggering scheduling of the collected tasks. When the registrar submits the first task through the router, the router resolves the default `TaskScheduler` bean and delegates to the `ThreadPoolTaskScheduler` declared above. Editing `application.yml` while the application is running does not mutate those existing registrations; the values were read when Spring processed the annotation.

### Runtime: From Queue Entry to SQL and Back

`ThreadPoolTaskScheduler` wraps the JDK's `ScheduledThreadPoolExecutor`. That executor maintains a delay queue ordered by the time entries become eligible. An idle worker can wait for the earliest entry instead of polling each scheduled method. The queued entry belongs to this process; it isn't a message in PostgreSQL, and there's no table of missed invocations to check on startup.

When a worker takes the entry, `ScheduledMethodRunnable.run` invokes the method using reflection, the JVM facility for calling a method represented by a `Method` object. The code runs on a thread with the `cleanup-` prefix. The method calls the store; `JdbcTemplate` gets a connection from the data source, binds `500` to the SQL parameter, and waits for PostgreSQL to return the update count. The worker remains occupied during that wait, even if the application is doing no CPU work on that thread.

After the runnable returns, the executor's fixed-delay operation computes the next eligible time. It reuses the periodic task rather than adding an entry every 30 seconds regardless of what the last run is doing. With fixed rate, the executor instead advances the planned time by the interval. With cron, Spring uses a `CronTrigger` to calculate the next calendar match. The ordinary cron trigger used for `@Scheduled` bases its next calculation on completion, so a long run can skip calendar matches that passed while it was busy.

For repeating tasks, the default error handler in this Spring scheduler logs and suppresses an exception from the task so the schedule can continue. A failed SQL call does not turn into an immediate retry of the same attempt. The next attempt follows the timing rule. That distinction matters when the database is down: leaving the job scheduled is useful, but you still need to notice that none of its attempts are succeeding.

### See It Yourself

Set a breakpoint in `ScheduledAnnotationBeanPostProcessor.postProcessAfterInitialization` and stop when `beanName` is `downloadLinkCleanupJob`. Inspect the bean and follow the annotation processing to `ScheduledTaskRegistrar.scheduleFixedDelayTask`. You'll see the task definition before any cleanup SQL runs.

Next, break in `ScheduledMethodRunnable.run`. The call stack now belongs to a `cleanup-` worker rather than the thread that built the application context. Step into `purgeExpiredLinks` and watch the update count return from `JdbcTemplate`. Resume execution, then compare the completion log and the next breakpoint hit: the second attempt can't start until the configured delay has passed.

**Key points**
- Spring discovers scheduled methods at startup and activates their registrations on context refresh.
- The scheduler queue holds timing entries in memory; it does not hold business records or execution history.
- In this example the scheduler thread stays occupied until the JDBC call and the job method return.

## Make It Safe in Production

The tempting cleanup query is also the one that does the most work after an outage:

```sql
DELETE FROM download_link
WHERE expires_at <= statement_timestamp(); -- Wrong: no limit on rows changed per attempt.
```

A single unbounded statement can hold many row locks and generate a burst of database writes. PostgreSQL also has to reclaim space from deleted row versions later. The bounded statement in `DownloadLinkStore` limits rows *changed* per attempt. It does not limit the number of rows PostgreSQL might inspect, guarantee a short execution time, or eliminate the cost of deleting those rows.

The bound sets your maximum drain rate. One worker deleting 500 rows and waiting 30 seconds can approach 1,000 rows per minute only if the SQL and other work take negligible time. If 1,200 links expire each minute, a backlog grows even when every attempt succeeds. Before increasing the batch size or frequency, check how much headroom the database has and how old you're willing to let the oldest expired row become.

### Running More Than One Copy

A replica is another running copy of the application. Each replica has its own context, scheduler, and threads. Starting two replicas gives you two cleanup schedules, even though there is only one `@Scheduled` method in the code.

```mermaid
flowchart TD
    A["Replica A"] -->|"Locks and deletes"| First["First eligible batch"]
    B["Replica B"] --> Scan["Candidate scan"]
    Scan -->|"Candidate locked by Replica A"| Skip["Skip row"]
    Skip -->|"Keep looking"| Scan
    Scan -->|"Candidate available"| Delete["Lock and delete in Replica B"]
```
1. **Replica A** locks and deletes the **First eligible batch**. The locks protect the selected rows until its statement's transaction ends.
2. If **Replica B** runs at the same time, it starts its own **Candidate scan** in expiration order against the same table.
3. When **Candidate scan** reaches a row still locked by **Replica A**, it takes the **Skip row** branch rather than waiting for that row.
4. **Skip row** returns to **Candidate scan** so **Replica B** can look for other eligible rows. Its selection stops at the batch limit or when it runs out of candidates.
5. An available candidate goes to **Lock and delete in Replica B**. The row lock claims it for that transaction. Both replicas can do useful work without both claiming the same row.

This design is safe to repeat because deleting a row that is already gone has no further effect. `SKIP LOCKED` makes concurrent passes useful, not mandatory: if only one replica is running, the same statement still works. A zero count can mean the table contains no expired rows *or* that the available candidates were locked. It is not proof that the entire table is clean.

Skipping row locks doesn't bypass table-level locks, such as a lock held by some schema changes. It also doesn't cap fleet-wide work. Four replicas can each select up to 500 rows at roughly the same time. If that burst is too large, run cleanup in a separately scaled worker deployment or reduce how much each attempt takes on.

### Bound Waits and Watch Backlog Age

A data source typically uses a connection pool, which keeps a fixed supply of database connections for callers to borrow and return. The `connection-timeout` in `application.yml` limits how long HikariCP waits for a connection from its pool. It doesn't limit a statement that already has one. If the worker shares a pool with request-handling code, raising the scheduler's thread count can make both workloads slower by adding more callers to the same bottleneck.

A PostgreSQL statement timeout addresses a different wait. For example, if this worker connects with a dedicated login role named `download_cleanup_app`, you can set a default for its new database sessions:

```sql
ALTER ROLE download_cleanup_app SET statement_timeout = '5s';
```

That limit applies to every statement in new sessions for that role, not just the cleanup query. Don't apply it blindly to a shared application login. Reopen existing pooled connections when changing the role default, and treat a timeout as a failed attempt rather than a successful deletion of zero rows.

To check whether cleanup is keeping up, look for the oldest row that is already expired:

```sql
SELECT expires_at AS oldest_expired_at
FROM download_link
WHERE expires_at <= statement_timestamp()
ORDER BY expires_at, id
LIMIT 1;
```

Compare that timestamp with the current database time. If the age keeps rising while the job logs full batches, the worker isn't draining the backlog fast enough. If the age rises while successful completions disappear, investigate errors and timeouts first. A log saying “job started” won't tell those two cases apart.

**Key points**
- A batch limit caps rows changed per statement, not query time or work across all replicas.
- Coordinate shared rows in the database; no scheduler thread can see what a different process has claimed.
- Track backlog age and successful completion, not just the number of starts.

## What Spring Scheduling Is NOT

```mermaid
flowchart TD
    Timer["In-process scheduler"] --> Attempt["Cleanup attempt"]
    Check["Request-time expiry check"] --> Eligibility["Link eligibility"]
    Locks["Database row locks"] --> Claims["Nonoverlapping row claims"]
    Records["Persistent job records"] --> Recovery["Recovery after restart"]
```
1. **In-process scheduler** starts a **Cleanup attempt**. It answers when to call the method, not what the method is allowed to change.
2. **Request-time expiry check** determines **Link eligibility** even if no cleanup attempt has run recently.
3. **Database row locks** provide **Nonoverlapping row claims** for concurrent cleanup transactions. The timer does not coordinate those claims.
4. **Persistent job records** can support **Recovery after restart** when a system needs to track particular occurrences. This cleanup job has no such records because it can rediscover unfinished work from the table.

### Not an Expiration Check

The presence of a row says that it has not been deleted. It doesn't say that the link is still valid. After the application has authenticated the link and resolved its row ID, the time check still belongs on the request path. These prepared statements show the difference:

```sql
PREPARE link_exists_only (bigint) AS
SELECT id FROM download_link
WHERE id = $1; -- Wrong: an expired row can still exist.

PREPARE link_is_eligible (bigint) AS
SELECT id FROM download_link
WHERE id = $1
  AND expires_at > statement_timestamp(); -- Check expiry even if cleanup is late.
```

At the cutoff, the row stops qualifying for a download and starts qualifying for deletion. Delaying the delete changes storage usage, not access. An internal row ID is not a download credential; these queries only illustrate the expiration decision.

### Not a Cluster-Wide Lock

A lock in Java memory can coordinate threads in one process, but it can't stop another replica from starting the same method. The row locks in this example solve a narrower and more useful problem: concurrent attempts must not claim the same row. They do not make one application instance the sole runner.

If the operation instead requires one global occurrence, such as closing a business day, give that occurrence a durable identity, such as the business date, and coordinate ownership across replicas. Design for what happens if the owner crashes midway. Controlling who starts is not the same as knowing who finished.

### Not a Durable Job Queue

A durable queue stores work outside the process so a worker can resume taking work after a restart. `@Scheduled` doesn't store occurrences or track acknowledgments. If the process is down at 02:15 UTC, an ordinary daily cron registration does not replay that occurrence when the application comes back.

That trade is fine for cleanup because the row itself is evidence of unfinished work. It's a poor fit for an operation where each occurrence matters independently, such as issuing a statement for every billing period. For that, persist the business work and its state; use a timer to look for pending work only if polling is the right way to find it.

**Key points**
- Cleanup timing must not decide whether a user can access an expired link.
- One schedule per process is not one schedule for the whole fleet.
- Use an in-process timer when missed ticks don't need to be recovered individually.

## Putting It All Together

Verify the behavior with two rows, not by waiting for real links to expire. Apply the schema, then insert one row that should disappear on the first pass and one that should remain. Save the IDs returned by the insert so you can distinguish them from anything else already in the table.

```sql
INSERT INTO download_link (expires_at)
VALUES (statement_timestamp() - interval '1 minute'),
       (statement_timestamp() + interval '1 day')
RETURNING id, expires_at;
```

Set `DB_URL` to the database's JDBC URL, `DB_USER` to the login role, and `DB_PASSWORD` to its password in your local environment. Start the application with `mvn spring-boot:run` from a Maven project configured with the Spring Boot plugin. Once the first pass finishes, inspect the table:

```sql
SELECT id, expires_at
FROM download_link
ORDER BY id;
```

On a fresh table, with a single worker and no other writes, the first pass should report one deleted row. The row expiring tomorrow should still be present. The next pass should report zero. That result checks both sides of the rule: the job removes expired rows and leaves live rows alone.

```mermaid
stateDiagram-v2
    [*] --> Waiting
    Waiting --> Running: Delay expires and worker is free
    Running --> Waiting: Attempt finishes
    Waiting --> Offline: Process stops
    Offline --> Waiting: Process restarts
```
1. The initial state enters **Waiting** when the process registers the cleanup schedule. The first wait uses the initial delay.
2. **Waiting** becomes **Running** when the delay expires and a worker is free. The job asks PostgreSQL for one batch at that point, not before.
3. **Running** returns to **Waiting** when the attempt finishes. The recurring delay starts from that completion.
4. Stopping the process between attempts moves **Waiting** to **Offline**. The in-memory schedule disappears, but the database rows remain.
5. Restarting moves **Offline** back to **Waiting** with a new registration and a new initial delay. The next query finds eligible rows without replaying old ticks.

Try the last two steps explicitly. Stop the worker between attempts, insert another expired row, and leave the worker off for more than 30 seconds. Restart it. The new first attempt should delete that row without running a burst of makeup attempts. This is the property that makes the design useful: the timer can forget its past because PostgreSQL still holds the unfinished work.

**Key points**
- Verify both deletion and preservation: an expired row disappears, and a live row remains.
- Test a restart as well as a successful run; they exercise different guarantees.
- Let Spring decide when to try, and let durable data decide what still needs doing.
