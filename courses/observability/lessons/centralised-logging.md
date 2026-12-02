# Centralised Logging

At 14:07, a customer reports that `checkout-api` rejected order `ORD-8042`. You open a terminal on one server and find nothing. A second server has the rejection, but the process that logged the first attempt was replaced five minutes ago. No one can tell whether the two attempts failed for the same reason.

The team changes where it looks. Each application process writes a structured event—a record with named fields—to standard output, the process’s normal output stream. A collector, a separate process that reads and forwards those records, sends them to a shared service that stores them for search.

At the next incident, you search for `ORD-8042` in a five-minute window. Two records appear from different application instances. One says the payment service did not respond before its deadline. The other says checkout declined to try the same payment again while the first attempt’s outcome was unknown.

Then the shared service goes down. Checkout still takes orders, but its newest records stop appearing in search. This is the distinction that matters in production: a successful request, a written log line, and a searchable record are three different outcomes.

**Centralised logging is the practice of collecting events from separate processes into a shared search system with explicit limits on what is retained and what can be lost.**

## Decide What a Record Must Answer

Start with an incident question: “Why did checkout reject this order?” The answer needs a timestamp, a service name, an instance identifier, a stable event name, and a reason. An order identifier lets you find the record without knowing which instance wrote it. You do not need the request body, a payment token, or the customer’s address.

Use a stable name such as `checkout.rejected` to group records that describe the same outcome. Keep the instance and order identifiers in separate fields. An instance identifier names one running copy of a service; an order identifier names one business object. Combining either with the event name makes queries harder to keep stable across deployments.

A correlation ID is an identifier attached to related records so you can retrieve them together. A request ID is one kind: it follows one request, not every attempt to place an order. Search by order ID when you want all attempts, and by request ID when you want to follow one attempt across services. Neither identifier should grant access to the underlying order.

```mermaid
flowchart LR
    A["Checkout instance A"] --> C["Collector"]
    B["Checkout instance B"] --> C
    C --> D["Shared store"]
    E["Incident query"] --> D
```
1. **Checkout instance A** writes the first attempt to its own output. It does not need to know which other instance will receive the next request.
2. **Checkout instance B** writes the second attempt with the same event schema, so its fields have the same meaning as A’s.
3. The **Collector** reads both sources and forwards their records. This keeps storage access and delivery retries out of the checkout code.
4. The **Incident query** asks the **Shared store** for a time window and an order ID. The store can return records from both instances without contacting either process.

Choose what counts as an event before you choose a storage engine. Log the decision at the point where you know the outcome, not every method that helped reach it. A network exception may explain why a dependency call failed; the checkout decision explains what the application did in response. If you need both, give them different event names. Do not emit the same failure at every layer and count those copies as separate incidents.

Logging frameworks assign each record a level. Use `INFO` for a normal business outcome, such as a declined payment. Use `WARN` for a condition you want operators to notice, such as a dependency timeout that forced checkout to reject a request. Assign the level based on what happened, not whether the HTTP response looked successful.

**Key points**
- Start with the incident question and keep only the fields needed to answer it.
- Keep event names stable and use separate fields for values that vary per request.
- Write records where the application knows the outcome.

## Emit One Structured Event

This example records a checkout rejection caused by a payment deadline. The identifiers passed to the method are assumed to come from server-controlled context, not arbitrary headers or request bodies. The order ID is an approved opaque reference: it identifies an order without embedding a name or other customer data. Even opaque references still warrant access controls.

Here is the wrong way to log the decision. It serialises whatever the caller happens to pass and makes schema changes invisible to reviewers of the logging code.

```java
package com.example.checkout;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public final class UnsafeCheckoutLog {

    private static final Logger LOG = LoggerFactory.getLogger(UnsafeCheckoutLog.class);

    public void rejected(String orderId, Object paymentRequest) {
        LOG.warn("Rejected order {} with payment request {}", orderId, paymentRequest); // Can expose credentials or customer data.
    }
}
```

Build the record from an allowlist: the fields explicitly permitted for this event. Simple Logging Facade for Java (SLF4J) is the logging interface the application calls. Its fluent API attaches key-value pairs to the event separately from its message. A structured encoder, the part that turns the event into bytes, can write those pairs as JSON fields.

```java
package com.example.checkout;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

@Component
public final class CheckoutDecisionLog {

    private static final Logger LOG = LoggerFactory.getLogger(CheckoutDecisionLog.class);

    public void paymentDeadlineExceeded(String orderId, String requestId) {
        LOG.atWarn()
                .addKeyValue("event", "checkout.rejected")
                .addKeyValue("order_id", orderId)
                .addKeyValue("request_id", requestId)
                .addKeyValue("reason", "payment_timeout")
                .log("Checkout rejected after payment deadline"); // Emit only the approved fields.
    }
}
```

Inject `CheckoutDecisionLog` through the checkout service’s constructor. Call it when the service decides to reject the order, not inside the payment client’s retry loop. If the client makes three attempts and checkout rejects the order once, this method should run once for that decision.

With Spring Boot’s default Logback backend, `logging.structured.format.console` selects the JSON format for the console. An appender is the logging component that writes records to a destination; here the console appender writes to standard output. This configuration uses Logstash JSON, which is a format choice and does not require a Logstash process.

```yaml
spring:
  application:
    name: checkout-api

logging:
  structured:
    format:
      console: logstash
    json:
      add:
        service: "${spring.application.name}"
        instance_id: "${HOSTNAME:local}"
```

For this deployment, `HOSTNAME` identifies the container. A production deployment should supply a distinct value for each running copy. The `local` fallback is useful for development, not for distinguishing replicas.

```mermaid
flowchart LR
    A["Checkout decision"] --> B["Approved event fields"]
    B --> C["Structured encoder"]
    C --> D["One JSON line on stdout"]
```
1. The **Checkout decision** determines that the payment deadline caused the rejection. It calls the logger once because the service made one decision.
2. **Approved event fields** carry the event name, safe identifiers, and reason. The application never passes the payment object to the logger.
3. The **Structured encoder** turns those fields and logging metadata into JSON. It escapes special characters rather than splicing raw text into a JSON template.
4. **One JSON line on stdout** gives the collector one record to read and parse. This is an output boundary, not a confirmation that the record was stored.

Do not build JSON with string concatenation. A value containing a quote can break the document; a value containing a newline can break line-based collection. A JSON encoder solves the representation problem, not the privacy problem. It will faithfully encode a secret if you give it one. The same warning applies to an exception message from a downstream service: it may contain data you never intended to keep.

**Key points**
- Use an allowlist at the application boundary, not a blacklist after collection.
- Configure the encoder to write JSON and keep the human-readable message separate from query fields.
- Log one checkout decision even if several dependency attempts led to it.

## Under the Hood

Follow one call from `LOG.atWarn()` to a searchable row. For a local lab, use a runnable Spring Boot JAR in Docker and PostgreSQL as the shared store. The collector below is deliberately small and runs once per import. It exposes each boundary without pretending to be a production delivery agent.

```mermaid
sequenceDiagram
    participant App as App
    participant Log as Logback
    participant Host as Docker
    participant Agent as Collector
    participant DB as Postgres
    App->>Log: Submit warning event
    Log->>Host: Write JSON to stdout
    Agent->>Host: Request retained output
    Host-->>Agent: Return JSON lines
    Agent->>DB: Stage selected records and insert with parsed timestamps
    Agent->>DB: Send COMMIT after successful insert
    DB-->>Agent: Acknowledge commit
```
1. **App** submits the warning event to **Logback**. The event contains the message and structured fields assembled by the logging call.
2. **Logback** encodes the event and writes a line to standard output. **Docker** captures the container’s output so it can be read after the application call returns.
3. **Collector** requests the output retained by **Docker**. It runs separately from the checkout request thread.
4. **Docker** returns the retained lines to **Collector**. It does not return output already discarded by log rotation.
5. **Collector** skips non-JSON lines and records that are not `checkout.rejected` objects, then asks **Postgres** to load and insert the selected records. A database error, such as an unparseable event timestamp, fails the lab import.
6. **Postgres** commits the transaction. A new search can see the inserted records after commit, assuming it can access the table.

### From the Logger to the Container

At startup, Spring Boot initialises logging before the application starts handling requests. `LogbackLoggingSystem` configures the default Logback setup using the logging properties available from the application environment. Logback’s `LoggerContext` holds the logger hierarchy, level configuration, and attached appenders. The console appender and structured encoder are configured once, not created for each request.

At run time, SLF4J’s `Logger.atWarn()` returns a `LoggingEventBuilder`. When the level is disabled, SLF4J’s default fluent path returns a no-op builder. That does not stop Java from evaluating method arguments before the builder receives them. A statement such as `.addKeyValue("details", expensiveSnapshot())` can still do work at a disabled level. The example passes values the service already has.

When the terminal `.log()` call submits the enabled event, Logback routes it through the applicable appenders. Its `ConsoleAppender` is an `OutputStreamAppender`: the configured encoder produces bytes and the appender writes them to the output stream. With this synchronous console path, that happens on the thread executing `paymentDeadlineExceeded`. Checkout does not wait for PostgreSQL, but it can wait on standard output if the runtime cannot drain that stream fast enough.

Docker captures the output through a logging driver, the runtime component responsible for handling container logs. In this lab, the `json-file` driver records the output and supports rotation. Rotation bounds storage by replacing or deleting old log files. The application’s JSON is the payload inside Docker’s own record; `docker logs` returns the application output rather than the driver’s private on-disk wrapper. Do not build a collector that depends on reading Docker’s internal files directly.

Create a `Dockerfile` for the lab. Place the runnable Spring Boot JAR at `target/checkout-api.jar` in the build context.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/checkout-api.jar app.jar
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

Run the container with explicit rotation. Start checkout and trigger a payment timeout through its normal request path before importing output. The flags bound Docker’s retained files; they do not guarantee a minimum retention window.

```bash
docker build -t checkout-api:logging-lab .
docker run -d --name checkout-api \
  --log-driver=json-file \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  -p 127.0.0.1:8080:8080 \
  checkout-api:logging-lab
```

### From Container Output to Search

In a continuous pipeline, a collector tracks a checkpoint: a saved position from which it can resume reading. It may hold parsed records in an in-memory queue or write them to a disk buffer, which keeps pending records across collector restarts if the disk survives. A delivery worker sends a batch, a group of records sent together. Batches reduce per-request overhead but mean recent records can wait before being sent. The lab has no checkpoint or retry loop; rerunning the same import can insert duplicates.

Use PostgreSQL’s `jsonb` type to retain the event as a JSON document and a `timestamptz` column for the parsed event time. The index is a separate structure that helps PostgreSQL locate rows without reading the whole table. Here it supports a specific incident query: equality on service and order ID, followed by a time range. Other query shapes may need a different index or a scan. Do not index every field just because it exists.

Save the following as `logging.sql`. `ingested_at` records when PostgreSQL executes the insert, not when the application emitted the event or when the transaction committed.

```sql
CREATE TABLE log_record (
    event_at timestamptz NOT NULL,
    ingested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    document jsonb NOT NULL
);

CREATE INDEX log_record_order_lookup
    ON log_record ((document->>'service'), (document->>'order_id'), event_at);
```

The import command uses `jq` to parse JSON and filter for the event under study. It then serialises the retained documents as single-column CSV, quoting them so PostgreSQL’s `COPY` receives the full JSON text. The staging table is a temporary table visible only to the database session. It keeps the load and the conversion of `@timestamp` inside one transaction. A malformed timestamp aborts that transaction instead of silently assigning the current time to the record.

```bash
set -euo pipefail

psql "$LOG_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f logging.sql

docker logs checkout-api > checkout-stdout.log 2> checkout-stderr.log

jq -Rr '
  fromjson?
  | select(type == "object")
  | select(.event == "checkout.rejected")
  | [tojson]
  | @csv
' checkout-stdout.log > checkout-events.csv

psql "$LOG_DATABASE_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
CREATE TEMP TABLE incoming_log (document jsonb NOT NULL) ON COMMIT DROP;
\copy incoming_log (document) FROM 'checkout-events.csv' WITH (FORMAT csv)
INSERT INTO log_record (event_at, document)
SELECT (document->>'@timestamp')::timestamptz, document
FROM incoming_log;
COMMIT;
SQL
```

`LOG_DATABASE_URL` is a PostgreSQL connection string for the lab. The schema command is for first-time setup only. The parser deliberately skips non-JSON lines, so the Spring Boot startup banner does not fail the import. In production, count parse failures and investigate changes in their rate; silent drops can otherwise look like an application that simply stopped logging. The lab reads only the stdout snapshot, so it does not collect the separately captured stderr.

### See It Yourself

Run `docker logs checkout-api` before the import and find the event. Then run the query against the log database before and after importing. Replace the example timestamps with a short interval that includes your test. The comparison uses a half-open window: it includes the start and excludes the end, so adjacent windows do not return the same boundary record.

```sql
SELECT event_at,
       ingested_at,
       document->>'instance_id' AS instance_id,
       document->>'request_id' AS request_id,
       document->>'reason' AS reason
FROM log_record
WHERE document->>'service' = 'checkout-api'
  AND document->>'order_id' = 'ORD-8042'
  AND event_at >= TIMESTAMPTZ '2026-12-02 14:05:00+00'
  AND event_at <  TIMESTAMPTZ '2026-12-02 14:10:00+00'
ORDER BY event_at, ingested_at;
```

Seeing the record in Docker confirms it reached the runtime's retained output. If it is missing from search, check the selected stream, parser output, committed rows, and query scope before deciding where it was lost. Once the row appears, compare `event_at` and `ingested_at`. In this lab, the gap includes the time you waited before running the import. In production it also reflects clock differences between the application and the database, so a negative value is a reason to check clock alignment, not evidence that delivery ran backwards.

**Key points**
- The logger writes bytes on the request thread in this configuration; collection runs separately.
- Docker’s retained output and PostgreSQL’s committed rows are different states.
- Check the record at each boundary before attributing missing results to the application.

## Design for Slow and Missing Records

A logging pipeline is easy to size at steady traffic and easy to mis-size during an incident. If a payment provider slows down, you may generate more warnings and larger exception records at the same time. If the shared store is slow too, the collector’s pending work grows precisely when you need its output most.

Backpressure is what happens when a slow consumer forces an upstream component to wait or reject work. Every bounded stage needs a policy for that moment. The runtime can block or drop records depending on its configuration. The collector can retry, buffer, or discard. If it simply stops reading while the runtime continues rotating logs, records can disappear before the collector has had a chance to buffer them.

```mermaid
flowchart LR
    A["Pending batch"] --> B["Required acknowledgement received?"]
    B -->|Yes| C["Advance checkpoint"]
    B -->|No| D["Check buffer capacity"]
    D -->|Space left| E["Keep batch and retry"]
    E --> B
    D -->|Full| F["Apply overflow policy"]
```
1. A **Pending batch** holds records that have not been confirmed by the destination. The collector attempts to send it to the store.
2. **Required acknowledgement received?** asks whether the collector received the confirmation it requires. On **Yes**, **Advance checkpoint** records that confirmed input need not be read again, without passing any earlier unconfirmed input.
3. On **No**, **Check buffer capacity** determines whether the collector can retain the unconfirmed work for retry. The destination might have committed the batch even though its acknowledgement did not arrive.
4. With **Space left**, **Keep batch and retry** retains the records and tries the store again after a delay. The delay prevents an immediate retry loop from adding pressure to the destination.
5. With the buffer **Full**, **Apply overflow policy** means either discarding selected work or pausing reads, according to a policy you chose in advance. Pausing can still lead to loss if the source rotates unread records.

Size for bytes, not just event counts. If a collector receives 2 MiB per second and you want it to absorb a 15-minute outage, the incoming data alone is 1,800 MiB. That estimate excludes queue overhead and any existing backlog. If the store catches up at 3 MiB per second while 2 MiB per second keeps arriving, the backlog shrinks at only 1 MiB per second. Reserving space for the outage does not tell you how quickly the pipeline recovers.

For a Docker source, the application-latency trade-off is visible in the runtime settings. The first command leaves Docker’s default blocking delivery in place. The second selects non-blocking delivery with a bounded buffer between the container and the logging driver. Use one command at a time. Neither command changes how the collector buffers data for the shared store.

```bash
# Wrong when protecting checkout latency takes priority over retaining diagnostics.
docker run -d --name checkout-blocking \
  --log-driver=json-file \
  --log-opt max-size=10m --log-opt max-file=3 \
  checkout-api:logging-lab

# Choose an explicit limit and accept drops if the driver falls behind.
docker run -d --name checkout-nonblocking \
  --log-driver=json-file \
  --log-opt mode=non-blocking --log-opt max-buffer-size=4m \
  --log-opt max-size=10m --log-opt max-file=3 \
  checkout-api:logging-lab
```

The non-blocking setting addresses a slow logging driver, not every source of logging latency. The request thread still builds and encodes the event, and it still writes to the process stream. When the runtime buffer fills, new records can be dropped. Use that trade-off for ordinary diagnostics only if losing some records is preferable to stalling checkout. A larger buffer postpones overflow; it cannot absorb a sustained mismatch between input and output rates.

Expect duplicates when retrying an unconfirmed write. A commit can succeed even though its response is lost. The collector cannot tell whether to skip a write or repeat it from the timeout alone. If deduplication matters, generate a distinct event ID when the application creates the record, preserve it across delivery retries, and make the store enforce uniqueness. Do not deduplicate by request ID: several different events can legitimately describe one request.

Control query costs as deliberately as delivery costs. Cardinality is the number of distinct values in a field. Keep fields such as order ID available for targeted lookups, but avoid promoting every identifier to an indexed routing label, a field a log system uses to split or locate groups of records. For retention—the time for which data remains available—choose a window suited to incident response and a separate process for deleting expired data. A time-partitioned database can remove old data by dropping whole time-based partitions; the lab table has no such mechanism.

Watch the backlog age, ingest delay, parser rejections, and any drops the runtime or collector exposes. Send an alert for sustained lag through a path that does not depend on searching the affected logs. Test the policy by stopping the destination in a disposable environment: verify how checkout responds, whether memory and disk stay bounded, and whether the pipeline tells you what it could not retain.

**Key points**
- Give every bounded buffer an explicit overflow policy.
- Size for the incident rate and calculate how quickly the backlog can drain.
- Expect ambiguous writes and retries to produce duplicates unless the destination deduplicates them.
- Monitor delivery failure without relying on the failing search path.

## What Centralised Logging Is NOT

```mermaid
flowchart LR
    Q["Operational question"] -->|Which records match| L["Centralised logs"]
    Q -->|What is the overall rate| M["Metrics"]
    Q -->|Where did one request wait| T["Distributed traces"]
    Q -->|Can we prove a change| A["Audit records"]
```
1. The **Operational question** determines what evidence to consult. The same checkout incident can require more than one kind.
2. **Centralised logs** answer **Which records match** by returning individual events, such as rejected attempts for one order.
3. **Metrics**, numerical measurements collected over time, answer **What is the overall rate** without searching through every checkout record.
4. **Distributed traces**, linked timing records for one request as it crosses services, answer **Where did one request wait** when those operations were instrumented and the trace was retained.
5. **Audit records**, retained evidence of accountable actions, answer **Can we prove a change** when the system enforces the required controls on writing, access, and retention.

### Not a Metrics Backend

Count rejected orders from an application metric when you need to know how often checkout is failing. Search logs to understand individual cases. A count from logs describes the records that reached the store and matched your query. It does not automatically count events lost to rotation, filtering, or collector failure. Treat the two counts as different measurements until you understand what each one includes.

### Not a Distributed Trace

A request ID can connect two records, but it does not supply the start time, end time, and parent operation for every call. Sorting by timestamp is useful for a first pass, but clock differences and concurrent work can make that order misleading. Use the trace to inspect the instrumented request path; use logs to read the decisions made along it.

### Not an Audit Trail

The pipeline in this lesson can drop, filter, duplicate, and expire records. That is acceptable for diagnostics if you know the policy. It is not enough to prove who changed a payout account or when they approved it. For changes that require durable evidence, design a separate write path with the required transaction guarantees, retention rules, and access controls. Do not confuse a searchable copy with the record that provides those guarantees.

**Key points**
- Use metrics for rates and retained log records for individual explanations.
- Use traces for relationships and timings that timestamps alone cannot establish.
- Give required audit evidence its own delivery and retention guarantees.

## Putting It All Together

Return to `ORD-8042`. Start with the customer’s reported time, use a small window, and search by service and order ID. Read the reason and instance identifier on each result. If the payment service accepts the same request ID, use it to follow one attempt there. Only widen the search when the first query leaves a specific gap.

```mermaid
flowchart TD
    A["Time and order query"] --> B["Matching record found"]
    B -->|Yes| C["Read reason and request ID"]
    C --> D["Follow the attempt"]
    B -->|No| E["Check ingestion delay"]
    E --> F["Check source and collector"]
```
1. **Time and order query** narrows the search to the reported checkout and reduces the chance of mixing different attempts.
2. **Matching record found** determines the next step. On **Yes**, **Read reason and request ID** tells you what checkout decided and gives you a handle for the specific attempt.
3. **Follow the attempt** means searching related services with that request ID where it was propagated, rather than assuming every record for the order belongs to the same request.
4. On **No**, **Check ingestion delay** asks whether records from that source and time are reaching search at all. An empty result alone is not evidence that checkout never handled the request.
5. **Check source and collector** compares retained container output with what the collector parsed and what the store committed. If source rotation has removed the evidence, record the gap instead of guessing.

Before using the pipeline in production, exercise it with a known safe order reference. Confirm the expected event appears once during normal delivery, that no payment payload reaches storage, and that an operator can find the result with their normal permissions. Then restart the collector during delivery. If a duplicate appears, verify you can identify it; if a record disappears, identify the boundary at which it was lost.

The first useful production milestone is not “every service sends logs.” It is an on-call engineer who can explain one checkout rejection from the shared store, then tell the difference between “no matching event” and “this source was not delivering records.” Build that path for one service before increasing volume or widening access.

**Key points**
- Search by time and order first, then use the request ID to follow one attempt.
- Treat an empty query as a clue, not as proof that nothing happened.
- Validate the failure path as well as the successful import.
