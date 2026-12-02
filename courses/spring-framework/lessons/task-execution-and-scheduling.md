# Task Execution and Scheduling

At 09:00, a customer asks for a CSV export. The request thread builds the file before it responds. That takes three seconds for a small export, but when several customers ask at once, requests start waiting for threads instead of making progress.

The team moves exports into a backlog, a list of work waiting to run. A background job takes one export at a time. Now the request can acknowledge the work without waiting for the file, but the team still has to decide when the background job should take its next item.

Not every job needs the same clock. You want to sample the backlog every five seconds so you can see it grow. You want the export job to pause for two seconds *after* it finishes, so a slow export doesn’t erase that pause. And you want a daily report at 02:15 UTC, regardless of when the application started.

Preview requests are different again: there’s no timetable. A preview should run when someone asks for it, provided there’s room to do the work. That means deciding both **when work becomes eligible** and **where it runs**.

**Task execution is how Spring hands work to a thread, and scheduling is how Spring decides when work is eligible to run.**

## Choose the Right Clock

A *scheduler* decides when a task is due. A *task executor* accepts work that is ready now and arranges for a worker thread to run it. An executor may hold work in a queue until a thread is free. Those are separate responsibilities, even when the scheduler itself supplies the threads that run a scheduled method.

Spring’s `@Scheduled` annotation gives you three ways to express a repeating schedule. Pick the one that matches the promise you mean to make, not merely the one that produces the right interval when the system is idle.

```mermaid
flowchart TD
    Q["What sets the next run"]
    Q --> R["Fixed rate"]
    Q --> D["Fixed delay"]
    Q --> C["Cron"]
    R --> P["Planned start plus period"]
    D --> F["Completion plus delay"]
    C --> W["Next matching wall-clock time"]
```

1. **What sets the next run** asks which time should govern the job: a planned start, the previous completion, or a time on the calendar.
2. **Fixed rate** uses **Planned start plus period**. A five-second period creates planned starts five seconds apart, even if the work sometimes starts late.
3. **Fixed delay** uses **Completion plus delay**. The scheduler waits the full delay after the previous invocation finishes before another invocation is due.
4. **Cron** uses **Next matching wall-clock time**. An expression defines which calendar times match, and a time zone determines how to read those times.

For the backlog sample, use **fixed rate**. If the first planned start is at elapsed second 0, a five-second period gives planned starts at seconds 0, 5, and 10. With the thread-pool scheduler used in this lesson, if the first execution takes seven seconds, the second is already due when the first finishes. It can start immediately if a thread is available. The same periodic registration does not run two invocations at once; it runs late instead.

For the export drain, use **fixed delay**. If an invocation starts at second 0 and finishes at second 3, a two-second delay makes the next invocation eligible at second 5. If the next export takes eight seconds, the scheduler still waits two seconds after it finishes. The job deliberately processes one item per invocation, so that pause limits how fast this instance starts new exports.

For the daily report, use **cron**. A Spring cron expression has six fields: second, minute, hour, day of month, month, and day of week. `0 15 2 * * *` means 02:15:00 every day. Set the zone explicitly. Use UTC when the requirement is written in UTC; if the requirement is “02:15 local business time,” use that region’s time zone and test the daylight-saving transitions.

**Key points**
- Fixed rate spaces planned starts; fixed delay spaces a completion and the next eligible start.
- Cron matches calendar times in a time zone, not elapsed intervals since startup.
- Being due does not guarantee a thread is free to start the task.

## Wire the Export Service

A *bean* is an object Spring manages. This application defines two infrastructure beans: a scheduler for the three repeating jobs and an executor for previews. Each has a *thread pool*, a group of reusable worker threads. Separate pools keep a burst of previews from occupying the threads that run the timers. They do not isolate resources both pools use, such as a database.

```mermaid
flowchart TD
    C["Clock pool"] --> J["Export jobs"]
    J --> B["Export backlog"]
    R["Demo runner"] --> B
    R --> P["Preview proxy"]
    P --> E["Preview pool"]
    E --> S["Preview service"]
```

1. **Clock pool** invokes **Export jobs** when one of their three schedules is due.
2. **Export jobs** reads or processes **Export backlog**, depending on which method the clock invoked.
3. **Demo runner** puts two sample IDs into **Export backlog** at startup. That gives the jobs something to process without adding an HTTP endpoint.
4. **Demo runner** also calls **Preview proxy**, a Spring-created wrapper that intercepts the preview call before the service runs.
5. **Preview proxy** submits the call to **Preview pool**, which either accepts it or rejects it when it has no capacity.
6. **Preview pool** runs **Preview service** on a preview worker. That work is independent of the export schedule.

Put each public class in its own file under `src/main/java/com/example/exports`. Start with the application and its two pools:

```java
package com.example.exports;

import java.util.concurrent.ThreadPoolExecutor;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.scheduling.annotation.EnableAsync;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

@SpringBootApplication
@EnableScheduling
@EnableAsync
public class ExportApplication {

    public static void main(String[] args) {
        SpringApplication.run(ExportApplication.class, args);
    }

    @Bean
    ThreadPoolTaskScheduler taskScheduler() {
        var scheduler = new ThreadPoolTaskScheduler();
        scheduler.setPoolSize(2);
        scheduler.setThreadNamePrefix("clock-");
        return scheduler;
    }

    @Bean
    ThreadPoolTaskExecutor previewExecutor() {
        var executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(2);
        executor.setMaxPoolSize(2);
        executor.setQueueCapacity(8);
        executor.setRejectedExecutionHandler(new ThreadPoolExecutor.AbortPolicy());
        executor.setThreadNamePrefix("preview-");
        return executor;
    }
}
```

`@EnableScheduling` turns on detection of scheduled methods. `@EnableAsync` turns on interception of calls to methods annotated with `@Async`. The scheduler has two threads so the short sample can run while an export is in progress. The preview executor has two threads and room for eight waiting tasks. When both workers are occupied and the queue is full, the next submission fails rather than waiting for space.

Put the timing values in `src/main/resources/application.yml`. The `PT` values are duration strings: `PT5S` means five seconds.

```yaml
exports:
  schedule:
    sample-rate: "PT5S"
    drain-delay: "PT2S"
    cron: "0 15 2 * * *"
    zone: "UTC"

logging:
  pattern:
    console: "%d{HH:mm:ss.SSS} [%thread] %-5level %logger{24} - %msg%n"
```

The `${...}` placeholders read those settings when Spring registers the schedules. Editing the file while this process is running does not reschedule the jobs. The initial delay on the two interval jobs is in milliseconds; it postpones their first invocation, not every invocation.

```java
package com.example.exports;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class ExportJobs {

    private static final Logger logger = LoggerFactory.getLogger(ExportJobs.class);

    private final ExportBacklog backlog;

    public ExportJobs(ExportBacklog backlog) {
        this.backlog = backlog;
    }

    @Scheduled(
            fixedRateString = "${exports.schedule.sample-rate}",
            initialDelay = 1_000)
    public void sampleBacklog() {
        logger.info("Exports waiting: {}", backlog.waiting());
    }

    @Scheduled(
            fixedDelayString = "${exports.schedule.drain-delay}",
            initialDelay = 1_000)
    public void processNextExport() {
        backlog.processNext(); // Return only when this export attempt finishes.
    }

    @Scheduled(cron = "${exports.schedule.cron}", zone = "${exports.schedule.zone}")
    public void reportCompletedCount() {
        logger.info("Exports completed since startup: {}", backlog.completed());
    }
}
```

These are ordinary synchronous scheduled methods: Spring calls them without arguments, and their `void` signatures make it clear there is no result to consume. The demo backlog holds at most 16 IDs in memory. Its counts distinguish waiting work from completed work; an export that is currently running belongs to neither count.

```java
package com.example.exports;

import java.time.Duration;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.atomic.AtomicInteger;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

@Component
public class ExportBacklog {

    private static final Logger logger = LoggerFactory.getLogger(ExportBacklog.class);

    private final ArrayBlockingQueue<String> pending = new ArrayBlockingQueue<>(16);
    private final AtomicInteger completedCount = new AtomicInteger();

    public void enqueue(String exportId) {
        pending.add(exportId);
    }

    public int waiting() {
        return pending.size();
    }

    public int completed() {
        return completedCount.get();
    }

    public void processNext() {
        var exportId = pending.poll();
        if (exportId == null) {
            return;
        }

        logger.info("Starting export {}", exportId);
        try {
            Thread.sleep(Duration.ofSeconds(3));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            logger.warn("Interrupted export {}", exportId);
            return;
        }
        completedCount.incrementAndGet();
        logger.info("Finished export {}", exportId);
    }
}
```

A preview has no schedule. `@Async("previewExecutor")` names the pool that should run it. A `CompletableFuture` is a handle to a result that may not be available yet. The method body returns an already completed future containing the text it produced; the proxy gives the caller a separate future that represents the execution of the whole method on the worker.

```java
package com.example.exports;

import java.util.concurrent.CompletableFuture;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Service;

@Service
public class PreviewService {

    private static final Logger logger = LoggerFactory.getLogger(PreviewService.class);

    @Async("previewExecutor")
    public CompletableFuture<String> render(String exportId) {
        logger.info("Rendering preview for {}", exportId);
        return CompletableFuture.completedFuture("Preview for " + exportId);
    }
}
```

The runner calls `PreviewService` through its injected reference, so the call crosses the proxy. It handles two different failure points: the submission can be rejected immediately, or an accepted task can fail later. It does not call `join()`, which would make the runner wait for the result.

```java
package com.example.exports;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.core.task.TaskRejectedException;
import org.springframework.stereotype.Component;

@Component
public class DemoStartup implements ApplicationRunner {

    private static final Logger logger = LoggerFactory.getLogger(DemoStartup.class);

    private final ExportBacklog backlog;
    private final PreviewService previews;

    public DemoStartup(ExportBacklog backlog, PreviewService previews) {
        this.backlog = backlog;
        this.previews = previews;
    }

    @Override
    public void run(ApplicationArguments arguments) {
        backlog.enqueue("export-101");
        backlog.enqueue("export-102");

        try {
            previews.render("export-101").whenComplete((preview, failure) -> {
                if (failure != null) {
                    logger.error("Preview failed", failure);
                } else {
                    logger.info("Preview ready: {}", preview);
                }
            });
        } catch (TaskRejectedException rejected) {
            logger.warn("Preview submission rejected", rejected);
        }
    }
}
```

**Key points**
- Use a named executor so the asynchronous call goes to the pool you sized for it.
- Keep work inside the scheduled invocation when its completion must govern a fixed delay.
- Handle rejection at submission and execution failure on the returned future.

## Under the Hood

Spring builds the schedule once during application startup. After startup, the worker threads use that registration to invoke the method. They do not scan classes or parse the annotation on every tick.

```mermaid
sequenceDiagram
    participant C as Context
    participant P as Processor
    participant R as Registrar
    participant T as Clock pool
    participant J as Export jobs
    C->>P: Initialize job bean
    P->>R: Record fixed delay task
    C->>P: Publish refresh event
    P->>R: Finish registration
    R->>T: Schedule with fixed delay
    T->>J: Invoke processNextExport
    J-->>T: Return from method
    T->>T: Queue next eligible run
```

1. **Context** passes the initialized **Export jobs** bean to **Processor**. `@EnableScheduling` imports `SchedulingConfiguration`, which registers `ScheduledAnnotationBeanPostProcessor`. A bean post-processor is a Spring extension that can inspect or wrap a bean as it is created. This one finds `@Scheduled` methods during `postProcessAfterInitialization`.
2. **Processor** resolves the fixed-delay and initial-delay values and builds a `ScheduledMethodRunnable`, a callable unit that knows the bean and method to invoke. It records the runnable and timing information with **Registrar**, the `ScheduledTaskRegistrar`. There is no export execution at this step.
3. **Context** publishes `ContextRefreshedEvent` to **Processor** after the context has initialized its normal singleton beans. Boot calls `ApplicationRunner` after the refresh, so registration does not wait for `DemoStartup` to seed the backlog.
4. **Processor** finishes registration with **Registrar**. In this configuration the scheduler lookup finds the `ThreadPoolTaskScheduler` bean. **Registrar** submits each schedule using the corresponding scheduler operation.
5. **Registrar** calls `scheduleWithFixedDelay` on **Clock pool** for the drain. `ThreadPoolTaskScheduler` uses a JDK `ScheduledThreadPoolExecutor`. Its delayed-work queue keeps tasks ordered by when they become eligible, so workers can wait for due work without polling the application backlog.
6. A worker in **Clock pool** takes the due runnable and invokes **Export jobs** through `ScheduledMethodRunnable`. The method calls `backlog.processNext()` on that same `clock-` thread. There is no second worker handoff, which is why the scheduler can observe the end of the export attempt.
7. **Export jobs** returns to **Clock pool**. For fixed delay, the JDK executor bases the next due time on completion. **Clock pool** puts the periodic task back into the delayed-work queue for that next time.

The fixed-rate registration uses `scheduleAtFixedRate` instead. The next deadline advances from the previous planned deadline, not from the return of `sampleBacklog()`. The JDK executor does not run successive executions of a single periodic task concurrently. Distinct registrations are independent: a rate job can run while a delay job is running, and two `@Scheduled` annotations on one method create two registrations, not one shared schedule.

Cron uses a different mechanism. A *trigger* calculates the next execution time. Spring builds a `CronTrigger` from your expression and zone; `ThreadPoolTaskScheduler` uses a `ReschedulingRunnable` to schedule one execution at a time. After a run, it records the scheduled time, actual start, and completion in a `TriggerContext` and asks the trigger for the next time. The default cron trigger calculates from completion in normal operation, so a long run can skip matching times that passed while it was busy. It does not queue a separate execution for every missed calendar slot.

The preview path starts at a call from application code, not a timer. This diagram shows one possible ordering; a worker can start or finish before the caller receives its future.

```mermaid
sequenceDiagram
    participant R as Runner
    participant P as Preview proxy
    participant E as Preview pool
    participant S as Preview service
    R->>P: Call render
    P->>E: Submit callable
    P-->>R: Return future
    E->>S: Invoke render
    S-->>E: Return completed future
    E-->>R: Complete caller future
```

1. **Runner** calls `render` on **Preview proxy**. At startup, `@EnableAsync` brought in `AsyncAnnotationBeanPostProcessor`, which added asynchronous advice to the bean. Advice is code that intercepts a method call. The proxy intercepts this call before the target method starts.
2. **Preview proxy** uses `AnnotationAsyncExecutionInterceptor` to read the `previewExecutor` qualifier and submit a callable to **Preview pool**. The callable holds the invocation to perform on the worker. `ThreadPoolTaskExecutor` delegates to a JDK `ThreadPoolExecutor` with a bounded `LinkedBlockingQueue` for waiting tasks.
3. **Preview proxy** returns the caller’s `CompletableFuture` to **Runner** after submission succeeds, without waiting for rendering. If submission is rejected, this path throws `TaskRejectedException` instead of returning a future.
4. A worker in **Preview pool** invokes `render` on **Preview service**. That is why the rendering log appears on a `preview-` thread even though the runner made the call.
5. **Preview service** returns its completed future to the invocation running in **Preview pool**. The interceptor obtains the result of that target future on the worker. Returning another incomplete future from the target can keep the worker waiting; it does not free up the worker while that future finishes.
6. The submitted work completes the caller’s future for **Runner**, with either a value or an exception. The arrow represents completion of the handle, not a transfer back to the runner’s thread. A `whenComplete` callback can run on the completing thread or run immediately when attached to an already completed future.

### See It Yourself

Set a breakpoint in `ScheduledAnnotationBeanPostProcessor.postProcessAfterInitialization` for `ExportJobs`, then another in `ScheduledTaskRegistrar.scheduleTasks`. The first shows discovery of the method; the second shows the registrar turning the recorded timing into live schedules. At `ScheduledMethodRunnable.run`, check that the current thread starts with `clock-`. In `AsyncExecutionInterceptor.invoke`, check that the call is still on the caller’s thread before submission, then step into `PreviewService.render` from a breakpoint in its body and check for `preview-`. Use log timestamps rather than debugger pauses to measure the intervals.

**Key points**
- Annotation discovery and schedule registration happen at startup; invocations happen later on scheduler workers.
- Fixed rate and fixed delay use JDK periodic tasks; cron calculates and registers the next execution after a run.
- `@Async` submits work at a proxy boundary, then exposes completion through a separate future.

## When Work Runs Late

The first mistake is moving a scheduled method’s real work somewhere else while still expecting the clock to measure it. The second is putting `@Async` on a method and calling it directly from the same object. This class shows both mistakes; it is intentionally not registered as a bean in the demo.

```java
package com.example.exports;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.core.task.TaskExecutor;
import org.springframework.scheduling.annotation.Async;
import org.springframework.scheduling.annotation.Scheduled;

public class ExportTimingMistakes {

    private final ExportBacklog backlog;
    private final TaskExecutor executor;

    public ExportTimingMistakes(
            ExportBacklog backlog,
            @Qualifier("previewExecutor") TaskExecutor executor) {
        this.backlog = backlog;
        this.executor = executor;
    }

    @Scheduled(fixedDelay = 2_000)
    public void drainBySubmitting() {
        executor.execute(backlog::processNext); // Delay starts after submission.
    }

    public void drainFromSameBean() {
        this.drainAsync(); // Direct call bypasses the proxy.
    }

    @Async("previewExecutor")
    public void drainAsync() {
        backlog.processNext();
    }
}
```

In `drainBySubmitting`, the scheduled method ends when `execute` accepts the task, not when the export finishes. If exports take three seconds and submissions arrive two seconds apart, workers can process them at the same time. If submissions outpace the workers, tasks wait in the executor queue and can eventually be rejected. For a real completion-to-start delay, use `ExportJobs.processNextExport`, where the call stays on the scheduler thread until the attempt ends.

In `drainFromSameBean`, the invocation is synchronous because `this` refers to the target object, not the proxy. When you want a genuine asynchronous handoff, use the `DemoStartup` and `PreviewService` arrangement: one bean calls an annotated method on another bean’s injected reference.

### Size for Work You Can Finish

When the export backlog always has an item, three seconds of work plus a two-second delay gives this registration an ideal rate of 12 exports per minute, before overhead. If 20 arrive per minute, around eight per minute accumulate while that rate holds. Adding a scheduler thread does not make this one registration drain faster. You would need to change the amount of work per invocation, the pause, or the design that limits export concurrency.

The preview pool has a different capacity limit. It admits ready work, not scheduled deadlines. The diagram shows admission while the pool is running normally, with `corePoolSize` and `maxPoolSize` both set to two.

```mermaid
flowchart TD
    S["Preview submission"] --> C["Fewer than two workers"]
    C -->|Yes| N["Start a worker"]
    N --> R["Run preview"]
    C -->|No| Q["Queue has room"]
    Q -->|Yes| W["Wait for a worker"]
    W --> R
    Q -->|No| X["Reject submission"]
```

1. **Preview submission** first tests **Fewer than two workers**. This is a count of workers in the pool, not a count of workers currently busy.
2. If yes, **Start a worker** gives the new worker that task, and it can **Run preview** without putting the task in the queue.
3. If no, **Queue has room** decides admission. When there is room, **Wait for a worker** puts the task in the queue. An idle worker can take it immediately; otherwise it waits until one is free and can **Run preview**.
4. If **Queue has room** is false, **Reject submission** fails the call. The pool is already at its configured maximum and cannot create another worker to take the task.

Choose these limits against what the workers actually use. If preview workers need database connections, increasing the thread count can move the wait from the executor queue to the connection pool. An oversized queue can hide growing latency until callers start timing out. For a live service, track queue wait, run duration, rejection count, and scheduler lateness separately. A long queue wait and a long export point to different fixes.

A thread change also changes what context is available. A transaction bound to the request thread does not follow it into `@Async`, and submitting a task does not wait for that transaction to commit. If the worker needs a transaction, open one on the worker side. If the work must happen only after a committed change and survive a restart, persist the work with the change rather than relying on an in-memory handoff.

**Key points**
- A fixed delay measures the scheduled invocation, not work it submits and leaves running.
- A direct same-object call does not pass through the `@Async` proxy.
- Cap concurrency and queue depth against downstream capacity, and treat rejection as a normal overload outcome.

## What Task Execution and Scheduling Is NOT

### Not a Persistent Job Queue

The scheduler’s delayed-work queue, the preview executor’s queue, and `ExportBacklog` all live in one process. Restarting that process recreates the schedules but does not recover waiting IDs. The demo also removes an ID before processing it, so an interruption after removal can lose that export. Waiting longer on shutdown does not repair either failure mode.

If an acknowledged export must survive a restart, store it in a database or a durable queue. Record whether work is waiting, claimed, or finished, and define how an abandoned claim becomes available again. Let the timer prompt a worker to check for work; don’t make the timer the record of what still needs to happen.

### Not a Cluster-Wide Lock

A *replica* is another running instance of the same application. Each replica creates its own schedule registrations. If two replicas start with the daily cron enabled, each has a timer for 02:15 UTC.

```mermaid
flowchart TD
    A["Replica A timer"] --> RA["Replica A daily run"]
    B["Replica B timer"] --> RB["Replica B daily run"]
    RA --> D["Shared report destination"]
    RB --> D
```

1. **Replica A timer** makes **Replica A daily run** eligible at the matching time on its own scheduler.
2. **Replica B timer** independently makes **Replica B daily run** eligible. Neither registration checks for the other one.
3. **Replica A daily run** can write to **Shared report destination**.
4. **Replica B daily run** can also write to **Shared report destination**, so the destination can see duplicate writes unless the application coordinates them.

If the business needs one report per reporting date, use an explicit owner or an atomic claim that only one replica can acquire for that date. Also make publication *idempotent*: repeating it with the same date or report ID should not create a second visible report. A worker can crash after publishing but before recording completion, even if the claim worked correctly.

### Not a Deadline or a Retry Policy

A scheduled time tells you when a run is eligible, not when it must start or finish. Both `clock-` threads could be occupied at 02:15, delaying the daily report. Choose explicit timeouts for calls the jobs make, and alert on lateness or missing completion if the report has a deadline.

For repeating tasks, the thread-pool scheduler’s default error handling logs and suppresses an uncaught failure so later invocations can continue. The next invocation is not a retry of the failed item. In this example the item has already been removed, and the next invocation takes a different one. Retrying the same item requires retaining its identity and deciding which failures to retry and when to stop.

**Key points**
- In-process queues do not keep accepted work across a crash or restart.
- Each replica registers its own schedules; a shared outcome needs coordination and duplicate protection.
- Future ticks are neither completion guarantees nor retries of previously failed work.

## Putting It All Together

Use this minimal `pom.xml` with Java 25 and Maven 3.9 or newer. The starter is enough because this demo has no web server.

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
    <artifactId>export-clock</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter</artifactId>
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

Run `mvn spring-boot:run`. To see the cron path without waiting until 02:15 UTC, stop that process and run it again with a temporary override that matches every tenth second:

```bash
EXPORTS_SCHEDULE_CRON='*/10 * * * * *' mvn spring-boot:run
```

```mermaid
flowchart TD
    A["Start one instance"] --> B["Read log thread names"]
    B --> C["Clock threads"]
    B --> P["Preview worker"]
    C --> T["Compare scheduled timestamps"]
    P --> F["Check preview completion"]
```

1. **Start one instance** with the sample backlog and **Read log thread names** to distinguish the two pools without guessing from the order of the log lines.
2. **Clock threads** run the backlog sample, the export drain, and the count report. **Compare scheduled timestamps**: samples aim for five-second spacing; the second export cannot start until two seconds after the first attempt finishes; with the override, reports are due at seconds divisible by ten.
3. **Preview worker** prints the rendering line independently of those clocks. **Check preview completion** by finding the result log from the future callback. Use the rendering line, not the callback’s thread name, to verify which pool performed the work.

Before shipping a job, write down what you intend to happen when a run is slow, when work arrives faster than it can finish, and when the process dies mid-run. For this demo, the answers are “wait after each export,” “limit preview admission,” and “lose the in-memory work.” The first two are intentional timing and capacity choices. The third is a reason to change the storage design before acknowledging real customer exports.

**Key points**
- Read timestamps and thread names together: they show which clock was used and where the work ran.
- Test cron locally with a short expression without changing the production schedule.
- Choose the clock, concurrency limit, and recovery behavior separately.
