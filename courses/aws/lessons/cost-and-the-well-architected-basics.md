# Cost and the Well-Architected Basics

The team that runs a Java invoice service on AWS gets a larger bill after month-end. Finance asks which invoices drove the increase. The team can see that compute and log charges rose, but it cannot tell whether customers requested more exports or whether the service did more work for each export.

The first explanation sounds plausible: customers did request more exports. Then the team compares the number of attempts with the number of exports actually delivered. A slow dependency caused retries, and each attempt wrote the same large diagnostic entry. Meanwhile, extra workers stayed busy with retries after the customer-request peak had passed.

The team bounds retries, removes the repeated payload from normal logs, and counts each export once when its completion becomes durable. It keeps failed and late exports visible. That last choice matters: the fastest way to make a cost chart look better is to leave difficult work unfinished.

At the next review, the team compares the cost per completed export with completion time, failure rate, and backlog. It also checks that the change preserves its recovery and security requirements. Now finance can ask a better question: did we spend more because we delivered more, or because delivering the same work got more expensive?

**Cost optimization is the practice of reducing the cost of delivering a useful outcome while continuing to meet the workload’s operational, security, reliability, performance, and sustainability requirements.**

## Start With the Outcome

A *workload* is the application and the resources it uses to do a job. For the invoice service, that includes the Java workers, the queue that holds export requests, the database that tracks them, and the storage that holds finished files. An *outcome* is the result a customer cares about: one requested invoice export ready to download.

*Unit cost* is the cost assigned to a workload for a period divided by the number of outcomes it delivered in that period. If you assign USD 240 to the invoice service and it completes 120,000 exports, its unit cost is USD 0.002 per export. These are example inputs, not AWS prices. A monthly total tells you what you spent; unit cost helps you ask whether the service became more expensive to operate as demand changed.

The numerator is a policy decision before it is a query. Include costs the workload owns directly, such as its worker compute and log ingestion. For shared costs, such as a database used by several services, use a documented rule to assign a share or report the cost separately. State how you treat discounts, credits, and commitments. For example, you might compare amortized costs, which spread an upfront commitment over its term, on the same basis each month.

The denominator is also a policy decision. Define when an export counts, which customer requests qualify, and which time zone defines the reporting window. Start with completed customer exports, not requests accepted, queue messages consumed, or HTTP responses returned. If a job starts just before midnight and finishes just after it, the work and the completion can land in different daily windows. Use a longer period or follow a group of requests through completion when that boundary effect matters.

```mermaid
flowchart LR
    W["Invoice workload"] --> C["Assigned cost"]
    W --> E["Completed exports"]
    C --> U["Cost per export"]
    E --> U
    U --> R["Decision review"]
    G["Service requirements"] --> R
```
1. The **Invoice workload** incurs **Assigned cost**, including its direct costs and any shared costs assigned by an explicit rule.
2. The **Invoice workload** produces **Completed exports**, counted once per requested export that becomes ready to download.
3. **Assigned cost** supplies the numerator for **Cost per export**.
4. **Completed exports** supplies the denominator for **Cost per export** over the same reporting window.
5. **Cost per export** enters the **Decision review** so the team can compare changes under similar demand.
6. **Service requirements** also enter the **Decision review** so the team can reject a saving that leaves exports late, lost, or exposed.

### Put the Six Pillars in the Same Review

The *AWS Well-Architected Framework* is a set of questions for evaluating how you design and operate a workload. Its six focus areas are called *pillars*. Apply them to one decision at a time. Suppose the team proposes fewer workers outside business hours.

| Pillar | Question for the invoice service |
|---|---|
| Operational excellence | Can the on-call engineer detect a growing backlog and reverse the change without a code release? |
| Security | Will workers still use only the permissions they need, and will logs keep invoice contents out? |
| Reliability | Can the service still recover and finish accepted exports if a worker or an Availability Zone fails? |
| Performance efficiency | What happens to the time from request to download at normal load and at month-end? |
| Cost optimization | Does total assigned cost fall, or do longer runs and extra retries absorb the compute saving? |
| Sustainability | Does the change reduce resource use for the same work, or just shift work elsewhere? |

Make the acceptance conditions testable. For example, the team might require 99% of accepted exports to be ready within two minutes over a month, with a separate requirement to recover work after a worker failure. Those are example service requirements, not AWS defaults. Measure completion from the customer’s point of view: time spent waiting in a queue counts, even if each worker is fast once it starts.

**Key points**
- Measure the cost of a customer outcome, not the cost of a convenient event.
- Document the cost basis, shared-cost rule, completion event, and reporting window.
- Use all six pillars to decide whether a proposed saving is worth keeping.

## Count Work You Actually Delivered

A worker can receive the same job more than once. For example, it might save the finished export and then lose its connection before it acknowledges the queue message. The queue can deliver the message again. A counter inside the worker measures how often that line ran; it does not prove that another export became available.

The wrong approach below uses Spring’s `JdbcClient`, which executes SQL through a configured JDBC data source. It updates the job row and increments a Micrometer `Counter`, a process-level metric that records increments. The code ignores the number of rows changed, so a repeat delivery increments the counter even if the update did nothing. A crash after a successful update but before the increment can also undercount.

```java
package com.example.invoices;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.MeterRegistry;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class AttemptCountingCompletion {
    private final JdbcClient jdbc;
    private final Counter completions;

    public AttemptCountingCompletion(JdbcClient jdbc, MeterRegistry registry) {
        this.jdbc = jdbc;
        this.completions = registry.counter("invoice.export.completed");
    }

    public void complete(UUID exportId) {
        jdbc.sql("""
                UPDATE invoice_export
                SET status = 'COMPLETED', completed_at = statement_timestamp()
                WHERE id = :id AND status = 'PENDING'
                """)
                .param("id", exportId)
                .update();
        completions.increment(); // Counts repeat deliveries even when no row changed.
    }
}
```

The better approach separates two jobs. Metrics help you respond quickly to current behavior; durable records let you reconcile historical outcomes. A *durable record* is data that remains available after the process exits once the database commits it. Here, the job row is the durable record. This example shows only the completion path: the application creates a `PENDING` row when it accepts a request and can move an unsuccessful job to `FAILED`. It calls completion only after the requested file is available under a stable reference for that export.

```sql
CREATE TABLE invoice_export (
    id uuid PRIMARY KEY,
    status text NOT NULL CHECK (status IN ('PENDING', 'COMPLETED', 'FAILED')),
    completed_at timestamptz,
    CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL))
);

CREATE INDEX invoice_export_completed_at_idx
    ON invoice_export (completed_at)
    WHERE status = 'COMPLETED';
```

The primary key gives each export one row. The check prevents a completed row without a completion timestamp and a non-completed row with one. The partial index contains only completed rows; it can help the database count completions within a narrow window without indexing pending and failed jobs. It still costs storage and adds work to each completion. Check the query plan and write load before carrying this design into a high-volume shared database.

```java
package com.example.invoices;

import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class DurableExportCompletion {
    private final JdbcClient jdbc;

    public DurableExportCompletion(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public boolean complete(UUID exportId) {
        int updatedRows = jdbc.sql("""
                UPDATE invoice_export
                SET status = 'COMPLETED', completed_at = statement_timestamp()
                WHERE id = :id AND status = 'PENDING'
                """) // Only a pending export can record a completion.
                .param("id", exportId)
                .update();
        return updatedRows == 1;
    }
}
```

This update is *idempotent*: repeating it for the same completed export does not change the stored result. PostgreSQL coordinates concurrent updates to the same row. At its default `READ COMMITTED` isolation level, a competing update waits if needed and, after the winner commits, rechecks the condition against the updated row. It no longer matches `PENDING`. A `false` result here means no transition occurred; it does not distinguish a duplicate from an unknown or failed export. The caller must not treat all three cases as success.

```mermaid
flowchart TD
    D["Export delivery"] --> F["File ready"]
    F --> U["Complete pending row"]
    U -->|One row changed| C["New completion"]
    U -->|No rows changed| N["No new completion"]
    C --> W["Reporting window count"]
```
1. **Export delivery** gives a worker an export identifier. A repeat delivery can carry the same identifier.
2. **File ready** means the worker has made the requested file available before trying to mark the export complete.
3. **Complete pending row** attempts one conditional update for that export identifier.
4. If **One row changed**, **New completion** is the transition the reporting system can count after commit.
5. If **No rows changed**, **No new completion** means the attempt contributes nothing to the outcome count. The caller can inspect the row if it needs to distinguish the possible reasons.
6. **Reporting window count** selects committed completion records whose timestamps fall in the chosen interval.

For a report, use a *half-open interval*: include the start and exclude the end. Adjacent windows then cannot count the same completion at their shared boundary. `statement_timestamp()` records the start of the update statement, not the instant the transaction commits. Report after writes for the window have settled, and reconcile a closed window again if late-visible records matter.

```sql
SELECT count(*) AS completed_exports
FROM invoice_export
WHERE status = 'COMPLETED'
  AND completed_at >= TIMESTAMPTZ '2026-11-01 00:00:00+00'
  AND completed_at <  TIMESTAMPTZ '2026-12-01 00:00:00+00';
```

Keep file creation repeatable or reconcile files left by interrupted workers. A committed database row and a file write are separate actions; this SQL does not make them one transaction. Under load, also avoid running frequent month-wide counts on the same database that serves customers. Start with periodic reconciliation and move the aggregation away from the request path if you observe contention.

**Key points**
- Count one committed completion per export, not one increment per delivery.
- Use a conditional update to make repeat deliveries safe for the completion record.
- Treat file creation and database completion as separate operations that can fail independently.

## Under the Hood

Your completion query answers the denominator question. To get the numerator, the team first chooses a billing scope, a time range, and a cost basis. AWS services meter usage in units appropriate to the resource, such as bytes or time. AWS Billing applies pricing and applicable discounts or commitments to billed usage. The Cost Explorer API queries cost and usage data after it has been processed; it does not read live counters from your workers.

A *cost allocation tag* is a resource label activated for use in AWS billing data. For example, `Workload=invoice-export` can identify costs from supported tagged resources. Applying the resource tag and activating the tag key for cost allocation are separate actions. A blank workload result does not mean the service is free: the tag may not be usable yet, or some charges may not carry it. Inspect unfiltered spend and reconcile the gap before relying on a tag-filtered report.

The following report runs the AWS CLI to request monthly `AmortizedCost` grouped by AWS service. It compiles with the JDK alone and requires the `aws` executable on the reporting job’s `PATH` at runtime. This first query intentionally has no workload filter: it shows what the caller’s billing scope contains before the team assigns charges to the invoice service. Run it with credentials authorized for `ce:GetCostAndUsage` and for the billing data you intend to read. Use a dedicated reporting identity rather than adding billing permissions to export workers.

```java
package com.example.invoices;

import java.io.IOException;
import java.time.LocalDate;

public final class MonthlyCostReport {
    private MonthlyCostReport() {
    }

    public static void main(String[] args) throws IOException, InterruptedException {
        if (args.length != 2) {
            throw new IllegalArgumentException("Expected start and exclusive end dates");
        }

        LocalDate start = LocalDate.parse(args[0]);
        LocalDate stop = LocalDate.parse(args[1]);
        if (start.getDayOfMonth() != 1 || !stop.equals(start.plusMonths(1))) {
            throw new IllegalArgumentException("Expected one complete calendar month");
        }

        ProcessBuilder command = new ProcessBuilder(
                "aws", "ce", "get-cost-and-usage",
                "--region", "us-east-1",
                "--time-period", "Start=" + start + ",End=" + stop,
                "--granularity", "MONTHLY",
                "--metrics", "AmortizedCost",
                "--group-by", "Type=DIMENSION,Key=SERVICE",
                "--output", "json",
                "--no-cli-pager");
        Process report = command.inheritIO().start(); // Stream the CLI output without a Java-side pipe.
        int exitCode;
        try {
            exitCode = report.waitFor();
        } catch (InterruptedException interrupted) {
            report.destroy();
            throw interrupted;
        }

        if (exitCode != 0) {
            throw new IllegalStateException("Cost Explorer query failed with exit code " + exitCode);
        }
    }
}
```

```mermaid
sequenceDiagram
    participant Job as Java report program
    participant CLI as AWS CLI
    participant CE as Cost Explorer
    participant Out as Inherited standard output
    participant Analyst as Report analyst
    participant DB as PostgreSQL
    Job->>CLI: Start monthly cost query
    CLI->>CE: Send signed HTTPS request
    CE-->>CLI: Return groups and a next token if more pages remain
    CLI->>Out: Write one page of JSON
    CLI-->>Job: Exit with status
    Note over Job: Check exit status
    Out-->>Analyst: Billing JSON
    Analyst->>DB: Run completion count separately
    DB-->>Analyst: Return count visible to the query
    Note over Analyst: Assign cost and compare
```
1. The **Java report program** starts the **AWS CLI** with the month, cost metric, and grouping as command-line arguments.
2. The **AWS CLI** uses its configured credentials to sign the HTTPS request to **Cost Explorer**. The signature lets AWS verify the request’s identity and integrity.
3. **Cost Explorer** checks access and returns grouped results from processed billing data. If the response includes a `NextPageToken`, the **AWS CLI** does not follow it; the caller must repeat the same query with `--next-page-token`.
4. On success, the **AWS CLI** writes the combined JSON to inherited standard output. The **Java report program** checks the child’s exit status; it does not parse the JSON.
5. The **Report analyst** uses the successful billing output and runs the completion query separately for the matching interval.
6. **PostgreSQL** returns a count of matching records visible to that query. Uncommitted completions do not appear.
7. The **Report analyst** applies the allocation policy and divides assigned cost by the export count when that count is nonzero.

### From the Java Call to the Bill

At process startup, Java validates the dates and creates a `ProcessBuilder`. The builder holds the executable and its arguments; constructing it does not submit a billing query. `start()` launches a separate operating-system process and returns a `Process` handle. No shell interprets the arguments. The AWS CLI resolves credentials from its configured sources, which can include temporary credentials for the reporting job’s AWS role.

The CLI uses AWS Signature Version 4 to sign the request. `get-cost-and-usage` is not auto-paginated by the CLI: one run sends one request and prints one page. If the JSON contains `NextPageToken`, the caller must run the same query again with `--next-page-token`. `--no-cli-pager` turns off the interactive output viewer, not API pagination. `inheritIO()` lets the child write directly to the parent’s output and error streams, so Java does not need to drain pipes. The main thread blocks in `waitFor()` until the CLI exits, including time spent on network calls and retry delays. This design is suitable for a scheduled report, not for an endpoint expected to answer customer requests quickly. Cost Explorer API requests can incur charges, so frequent polling and unnecessary pagination are poor defaults for data that is not live.

The result contains time buckets, and each bucket contains groups. With one grouping dimension, the first key identifies the AWS service. Each group maps the requested cost metric to an amount and a unit. AWS returns the amount as text. If you sum it in Java, use `BigDecimal` and check the unit rather than converting the string to `double`. Do not add costs across units without an explicit conversion policy.

Grouping by service shows where AWS classifies charges, not which Java workload caused them. A database charge may belong to several workloads, and a discount or fee may be visible at a different scope from the worker usage. Assign direct costs where the evidence supports it, apply your shared-cost rule, and retain an unassigned amount. Keep the estimated flag with the report. Even if your export count is final, billing data can arrive later or be adjusted.

### See It Yourself

Use the AWS CLI to issue the same grouped query. First confirm which identity is active. Then inspect the time period, service keys, units, and estimated flag in the returned data. Running the CLI directly helps distinguish a permissions or scope problem from a problem launching it from Java.

```bash
aws sts get-caller-identity

aws ce get-cost-and-usage \
  --region us-east-1 \
  --time-period Start=2026-11-01,End=2026-12-01 \
  --granularity MONTHLY \
  --metrics AmortizedCost \
  --group-by Type=DIMENSION,Key=SERVICE \
  --output json \
  --no-cli-pager
```

To watch the Java path, put a breakpoint on `command.inheritIO().start()` and inspect `command.command()` before the call. Then inspect `exitCode` after `report.waitFor()` returns. For the same period, run the completion query and verify its time boundaries. If an unfiltered billing query returns spend but a tag-filtered query does not, investigate tag coverage and activation before changing the cost formula.

**Key points**
- Cost Explorer queries processed billing data, not live worker activity.
- Each AWS CLI run sends one signed request and returns one page; Java waits for the process to exit, and a `NextPageToken` must be followed explicitly.
- Keep billing scope, cost basis, currency, time boundaries, and estimate status visible in the report.
- Grouped charges still need a workload allocation policy before you compute unit cost.

## Control Spend Without Hiding Failures

A *budget* is a spending target with thresholds for notification or configured actions. AWS Budgets can alert when tracked cost crosses a threshold. It is not a synchronous gate that authorizes each request, and an alert can arrive after the activity that caused the spend. A budget is useful for catching cumulative drift; to respond while an incident is happening, watch signals that move with the workload.

For invoice exports, those signals include attempts per completion, age of the oldest queued job, and log bytes ingested. A higher attempt rate without more completions points to repeated work. An older queue tells you customers may already be waiting too long. A log-volume spike shows another way the same failure can spend money even if the worker count stays fixed. Use these signals together: high queue age on its own cannot tell you whether adding workers will help or overwhelm a struggling dependency.

```mermaid
flowchart TD
    S["Demand or failure signal"] --> Q["Check attempts and queue age"]
    Q -->|Demand grew| C["Check spare downstream capacity"]
    Q -->|Attempts grew| R["Bound repeated work"]
    C --> V["Verify service and cost"]
    R --> V
    V -->|Requirements missed| B["Reverse or revise"]
    V -->|Requirements met| K["Keep and monitor"]
```
1. **Demand or failure signal** starts the investigation. A rise in accepted exports, retries, or log volume can trigger it.
2. **Check attempts and queue age** compares work performed with work delivered and identifies whether customers are waiting longer.
3. If **Demand grew**, **Check spare downstream capacity** asks whether the database and storage can handle additional worker activity before the team adds concurrency.
4. If **Attempts grew**, **Bound repeated work** limits retries or worker concurrency while the team corrects the underlying failure. Both branches can apply at once.
5. From **Check spare downstream capacity**, **Verify service and cost** checks that any capacity change improves completion time without making each export unjustifiably expensive.
6. From **Bound repeated work**, **Verify service and cost** checks that fewer attempts do not mean accepted work was silently discarded.
7. If **Requirements missed**, **Reverse or revise** restores or adjusts the configuration and checks the backlog.
8. If **Requirements met**, **Keep and monitor** retains the change and checks it again during the next peak.

Start with the code path that repeats. Set a finite retry budget and decide which layer owns it. If both a caller and a worker try an operation three times, one original request can cause nine downstream attempts. During a dependency outage, that extra traffic can keep the dependency overloaded after it would otherwise recover. Use delays between retries, vary them so workers do not all retry together, and retry only operations that can safely repeat. Keep failed work visible for investigation rather than retrying forever.

Logging needs the same discipline. Never write the invoice payload just to find out why a job ran twice. Record identifiers and bounded fields that let you correlate work, subject to your data policy. In CloudWatch Logs, a retention policy controls how long events are kept; it does not stop the service from ingesting new events. Change the application’s log volume to reduce ingestion, and set retention separately to manage stored data. For example, after confirming that the group contains operational logs and no records that must be kept longer:

```bash
aws logs put-retention-policy \
  --region us-east-1 \
  --log-group-name /apps/invoice-export \
  --retention-in-days 30  # Changes retention, not ingestion.
```

In an environment managed by infrastructure as code, make the corresponding change in the source configuration instead of leaving an undocumented console or CLI change. Thirty days is an example, not a default recommendation. Check audit and incident-response requirements first: deleting the only copy of a required record is not a saving.

Once avoidable work is under control, consider *rightsizing*: choosing a resource size and amount of capacity that fit measured demand. Test the Java workers at representative peak concurrency. Smaller workers can spend more time in garbage collection, the JVM’s process for reclaiming memory, or lose throughput when requests wait for limited CPU. Fewer workers can also lengthen the time needed to clear a backlog after an outage. Keep the configuration that delivers the required throughput and recovery, not necessarily the one with the lowest hourly rate.

**Key points**
- Pair delayed billing alerts with workload signals that show problems as they happen.
- Stop repeated work before buying more capacity to process it.
- Treat log ingestion and log retention as separate cost controls.
- Test rightsizing at peak demand and during recovery, not only at idle.

## What Cost Optimization Is NOT

```mermaid
flowchart LR
    P["Savings proposal"] --> O["Same outcome counted"]
    O --> G["Requirements still met"]
    G --> T["Total cost really falls"]
    T --> A["Accept measured saving"]
```
1. **Savings proposal** identifies the resource, code path, or commercial term the team wants to change.
2. **Same outcome counted** checks that the comparison still uses the same definition of a completed export and has not excluded hard jobs.
3. **Requirements still met** checks performance, recovery, security, and operating requirements before claiming success.
4. **Total cost really falls** checks for costs moved into another service, account, or period, including any increase in repeated work.
5. **Accept measured saving** means the proposal passed those checks with evidence. If a check fails, revise the proposal rather than calling it a saving.

### Not the Cheapest Resource on the Price List

A smaller worker may cost less per hour and still cost more per completed export. If it processes fewer jobs per hour, it either runs longer or leaves customers waiting. If the system interprets slow work as failed work, you can pay for retries of jobs already in progress. Compare cost and successful throughput over the same load, with the same deadline. Keep enough capacity to handle the failures your service is designed to tolerate.

### Not a Spending Cap or a Discount Purchase

A budget notification does not shut down work. Stopping resources indiscriminately can break recovery or interrupt work customers already submitted. Decide in advance what you can safely defer, such as a non-urgent backfill, and what must keep running.

A *commitment discount* exchanges a usage or spending commitment for a lower effective rate on eligible usage. It can make a stable workload cheaper, but it cannot make unnecessary work useful. Size a commitment after measuring the steady baseline and considering planned migrations, changes in traffic, and the cost of leaving part of the commitment unused.

### Not a Certification or a One-Time Review

A Well-Architected review records findings and helps prioritize changes. It does not certify that the invoice service is secure, affordable, or ready for every failure. A report that says workers have enough capacity is stale after a traffic change or a new export format doubles the work per file. Give important findings an owner, a measurable acceptance condition, and a reason to revisit them.

**Key points**
- Compare total cost per successful outcome, not only the price of a resource.
- Use budgets and commitments for their intended roles; neither removes the need to control demand and waste.
- Treat a review as the start of measurable improvement, not a permanent endorsement.

## Putting It All Together

Begin with one service and a baseline you can reproduce. For the invoice team, use the same monthly window for assigned spend and committed completions. Include the cost basis and unassigned charges. Record attempts per export, the oldest queued job, completion within the two-minute target, and failures. If you cannot explain whether a change in unit cost came from spend or volume, make those two inputs visible before adding anything to the dashboard.

Pick the clearest source of waste. Suppose exports are delivered on time under normal demand, but failed dependency calls generate retries and duplicate logs at month-end. Test the retry limit and payload-free logging with a controlled subset of traffic or a representative load test. Verify that the same exports complete, that failures remain visible, and that operators can still diagnose the dependency problem. Keep worker capacity unchanged during this test if you want to attribute the result to the change in repeated work.

```mermaid
flowchart LR
    B["Record baseline"] --> H["Pick one hypothesis"]
    H --> T["Test the change"]
    T --> Q["Check outcome and requirements"]
    Q --> F["Reconcile billing"]
    F --> D["Record decision"]
    D --> B
```
1. **Record baseline** captures spending, completed exports, and customer-facing service measurements using a documented scope and period.
2. **Pick one hypothesis** names the expected mechanism, such as fewer repeated dependency calls reducing compute and log ingestion.
3. **Test the change** exposes the revised behavior to representative demand and failure conditions.
4. **Check outcome and requirements** verifies that accepted work completes on time, failures stay visible, and recovery is still possible.
5. **Reconcile billing** checks the expected saving once AWS cost data is available and looks for charges that shifted elsewhere.
6. **Record decision** says what the team kept or reverted, why, who owns it, and when it will be reviewed again.
7. The arrow back to **Record baseline** makes the accepted configuration the starting point for the next comparison.

Be precise about what a result proves. If the next month costs USD 300 and delivers 180,000 exports, unit cost is about USD 0.00167 per export. Compared with the earlier USD 240 and 120,000 exports, total spend rose 25%, while cost per export fell about 17%. Both statements are true. Neither proves that bounding retries caused the improvement: higher volume can spread fixed costs over more exports. Check attempts per export, log volume, and workload mix to see whether the expected mechanism actually changed.

Close the review by deciding what would make you reverse course. For example, if queue age grows and the fraction of on-time exports falls during the next peak, check whether the retry limit is leaving recoverable work unfinished. Keep the data that can distinguish that failure from a real capacity shortage. The goal is not to defend the saving; it is to deliver the same customer outcome with less avoidable work.

**Key points**
- Establish a reproducible baseline and test one explanation for waste at a time.
- Verify service requirements immediately and reconcile cost once billing data is available.
- Report total spend and unit cost together, and explain what changed in each.
- Record an owner, a rollback trigger, and a reason to revisit the decision.
