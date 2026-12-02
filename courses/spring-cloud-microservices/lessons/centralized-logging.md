# Centralized Logging

At 14:07 UTC, checkout returns `503` for order `00000000-0000-4000-8000-000000001842`. Support gives you the order ID and the time. One of the three `orders` containers has already restarted.

You find a warning from `orders`: the call to `inventory` failed. To find out why, you would have to search two more containers and hope the right one still has the record.

Instead, have both services write JSON with named fields and send those records to one store. Search for the order in a two-minute window. If two attempts overlap, use the failed attempt’s trace ID to narrow the results. If both attempts share a trace, use the attempt’s span relationships or an explicit attempt ID to distinguish them.

Now you can ask what each service observed without first figuring out where it ran. If an expected record is missing, you can check where delivery stopped instead of assuming the service had nothing to report.

**Centralized logging collects records from multiple processes in a shared store so you can search them together by time, source, and event fields.**

## Decide What Each Record Should Say

A structured log puts values in named fields instead of making you extract them from a sentence. Use a stable action name such as `inventory.reserve.failed` and put the order ID in its own field. The message can change without breaking an incident query. Agree on the field names and types across services before either service ships.

```mermaid
flowchart LR
    Orders["orders"] -->|Reservation call failed| Store["Shared log store"]
    Inventory["inventory"] -->|Stock database timed out| Store
    View["Incident view"] -->|Query by order ID and UTC window| Store
    Store -->|Return matching observations| View
```
1. `orders` reports `Reservation call failed` to the `Shared log store`. It knows the result of its call, not what happened inside `inventory`.
2. `inventory` reports `Stock database timed out` to the `Shared log store`. It can name that dependency because it made the database call.
3. The `Incident view` queries the store by order ID and UTC window. The store returns the matching observations without filtering on container names or message wording.

An order ID identifies business work; a customer can retry the same order. A trace ID identifies one traced execution. A span represents one operation within that execution, and a span ID identifies that operation. Use the order ID to find candidate attempts and the trace ID to separate attempts in different traces. For attempts within one trace, inspect the attempt spans and their relationships, or use an explicit attempt ID. Do not require every line to have a trace ID: a startup message, for example, is not part of an HTTP request.

Elastic Common Schema (ECS) defines conventional fields such as `service.name` and `event.action`. Put application-owned fields under an application-owned prefix, such as `checkout.order_id` and `checkout.dependency`. Those are extensions, not ECS fields. A permissive store may accept unknown fields; a strict mapping may reject them. An explicit namespace and field contract prevent collisions without relying on either behavior.

Log a failure when the details help someone decide what to do. If all you need is the failure rate, count outcomes with a metric instead of logging every success. Use a safe identifier approved for operator access; being a UUID does not make an order ID anonymous.

**Key points**
- Record what your service observed, with a stable action and consistent field types.
- Use the order ID to find business work, the trace ID to narrow the search, and span relationships or an attempt ID to distinguish retries within a trace.
- Keep custom fields in an application-owned namespace and approve their contents before emission.

## Ship a Record and Find It

The lab uses Spring Boot and Logback to write JSON to standard output, Fluent Bit to forward it, and OpenSearch to store and search it. A collector is a process that receives or reads logs and forwards them. Docker routes container output to Fluent Bit in this lab; production Kubernetes nodes normally use a different input path.

```mermaid
flowchart LR
    App["Spring Boot"] -->|JSON on stdout| Docker["Docker fluentd driver"]
    Docker -->|Forward envelope| Bit["Fluent Bit"]
    Bit -->|Decode the application line and bulk-write records| Search["OpenSearch"]
    Curl["Search client"] -->|Exact order ID query| Search
    Search -->|Matching hits or empty result| Curl
```
1. `Spring Boot` writes `JSON on stdout`, the application's ordinary output stream.
2. The `Docker fluentd driver` wraps the line in a `Forward envelope`. The envelope carries the application line in a field named `log`; it is not the application record itself.
3. `Fluent Bit` renames the envelope field to `docker_log_line` before attempting to parse it as JSON, then sends records using the OpenSearch bulk API.
4. The search client sends an exact-match query on the order ID. OpenSearch returns matching indexed documents, or an empty result if none are visible to the search.

### Build the producer

Use Java 25 and Maven 3.9 or later. The course targets Spring Boot `4.2.0`; the POM deliberately requires you to supply a version that your repository can resolve. Try the target first. If Maven cannot resolve it, check your repository or mirror and use a published Boot 4.x version that manages all three starters below and supports your JDK. A failed dependency download is not a logging failure.

Save this as `pom.xml`. The tracing starter selects Micrometer Tracing with Brave as the tracing implementation; an external trace backend is not needed to put IDs on local logs.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>orders-logging</artifactId>
  <version>1.0.0</version>
  <properties>
    <maven.compiler.release>25</maven.compiler.release>
  </properties>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-dependencies</artifactId>
        <version>${boot.version}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-actuator</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-zipkin</artifactId>
      <exclusions>
        <exclusion>
          <groupId>io.zipkin.reporter2</groupId>
          <artifactId>zipkin-reporter-brave</artifactId>
        </exclusion>
      </exclusions>
    </dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-compiler-plugin</artifactId>
        <version>3.14.1</version>
      </plugin>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
        <version>${boot.version}</version>
        <executions>
          <execution>
            <goals><goal>repackage</goal></goals>
          </execution>
        </executions>
      </plugin>
    </plugins>
  </build>
</project>
```

Save the following as `src/main/java/com/example/orders/OrdersApplication.java`. The endpoint deliberately returns `503`. It produces one failure record per call, not an actual inventory timeout or a second service's record.

```java
package com.example.orders;

import java.util.UUID;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}

@RestController
class ReservationController {

    private final ReservationFailureLog failureLog;

    ReservationController(ReservationFailureLog failureLog) {
        this.failureLog = failureLog;
    }

    @PostMapping("/orders/{orderId}/reservation-failure")
    ResponseEntity<Void> failReservation(@PathVariable("orderId") UUID orderId) {
        failureLog.inventoryUnavailable(orderId);
        return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).build();
    }
}

@Component
class ReservationFailureLog {

    private static final Logger log =
            LoggerFactory.getLogger(ReservationFailureLog.class);

    void inventoryUnavailable(UUID orderId) {
        log.atWarn()
                .addKeyValue("event.action", "inventory.reserve.failed")
                .addKeyValue("checkout.order_id", orderId.toString())
                .addKeyValue("checkout.dependency", "inventory")
                .log("Could not reserve inventory");
    }
}
```

Save this as `src/main/resources/application.yml`. The structured formatter receives `traceId` and `spanId` from the logging context. The rename settings give those values ECS names; they do not create IDs. The lab samples every trace to make correlation easy to inspect. Do not copy that sampling rate into production without measuring it.

```yaml
spring:
  application:
    name: orders
  main:
    banner-mode: "off"
logging:
  structured:
    format:
      console: ecs
    ecs:
      service:
        name: ${spring.application.name}
    json:
      rename:
        traceId: trace.id
        spanId: span.id
management:
  tracing:
    sampling:
      probability: 1.0
```

### Run the collector and store

Save as `Dockerfile`. The lab uses explicit image tags, not `latest`. A production build should use supported patch releases and pin the images it has tested.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/orders-logging-1.0.0.jar app.jar
ENTRYPOINT ["java", "-jar", "app.jar"]
```

Save as `fluent-bit.conf`. The `forward` input speaks the protocol used by Docker's `fluentd` driver; you do not need a Fluentd server. Rename the envelope's `log` string before parsing so it cannot collide with ECS fields under the `log` object path. On success the parser keeps the decoded fields and removes the wrapped line. On failure the envelope retains `docker_log_line`, which you can search for in the same index.

```ini
[SERVICE]
    Flush        1
    Log_Level    info
    Parsers_File /fluent-bit/etc/parsers.conf

[INPUT]
    Name    forward
    Listen  0.0.0.0
    Port    24224

[FILTER]
    Name    modify
    Match   orders
    Rename  log docker_log_line

[FILTER]
    Name          parser
    Match         orders
    Key_Name      docker_log_line
    Parser        json
    Reserve_Data  Off
    Preserve_Key  Off

[OUTPUT]
    Name               opensearch
    Match              orders
    Host               opensearch
    Port               9200
    Index              checkout-lab
    Suppress_Type_Name On
    Generate_ID        On
    Time_Key           collector_time
```

Save as `compose.yaml`. OpenSearch security is disabled **only for this local exercise**; the published ports bind to the host loopback address. Do not attach untrusted containers to the Compose network. The driver connects from the Docker daemon host, so these commands assume a local Docker engine, not a remote Docker context.

```yaml
services:
  opensearch:
    image: opensearchproject/opensearch:2.19.0
    environment:
      discovery.type: single-node
      DISABLE_INSTALL_DEMO_CONFIG: "true"
      DISABLE_SECURITY_PLUGIN: "true"
      OPENSEARCH_JAVA_OPTS: "-Xms512m -Xmx512m"
    ports:
      - "127.0.0.1:9200:9200"
  fluent-bit:
    image: fluent/fluent-bit:3.2.10
    volumes:
      - ./fluent-bit.conf:/fluent-bit/etc/fluent-bit.conf:ro
    ports:
      - "127.0.0.1:24224:24224"
  orders:
    build: .
    ports:
      - "127.0.0.1:8080:8080"
    logging:
      driver: fluentd
      options:
        fluentd-address: "127.0.0.1:24224"
        tag: orders
```

Build the JAR and start the store and collector first. Wait for the health request to succeed before creating the index. If the store exits, inspect `docker compose logs opensearch` before retrying; on Linux, check the Docker host's `vm.max_map_count` if the startup log reports that it is too low.

```bash
mvn -Dboot.version=4.2.0 clean package
docker compose up -d opensearch fluent-bit
curl --fail --retry 20 --retry-all-errors --retry-delay 2 \
  'http://localhost:9200/_cluster/health?wait_for_status=yellow'
```

Create the index once, before sending application records. A mapping tells OpenSearch how to interpret fields. `keyword` makes the full string available for exact matching rather than splitting it into words. OpenSearch maps dotted paths into its field hierarchy; the query does not need to assume whether the original JSON source displays a nested object or a dotted key.

```bash
curl --fail-with-body -X PUT http://localhost:9200/checkout-lab \
  -H 'Content-Type: application/json' --data-binary @- <<'JSON'
{
  "settings": { "number_of_replicas": 0 },
  "mappings": {
    "properties": {
      "@timestamp": { "type": "date" },
      "service": { "properties": { "name": { "type": "keyword" } } },
      "event": { "properties": { "action": { "type": "keyword" } } },
      "trace": { "properties": { "id": { "type": "keyword" } } },
      "span": { "properties": { "id": { "type": "keyword" } } },
      "checkout": {
        "properties": {
          "order_id": { "type": "keyword" },
          "dependency": { "type": "keyword" }
        }
      }
    }
  }
}
JSON
docker compose up -d --build orders
```

Once the service starts, call it from the host. Expect `503`, then allow for the collector's flush and OpenSearch's refresh, the step that makes an indexed record visible to search. Inspect `_source` for the service, event, order, trace, and span values. This verification does not ask for a particular JSON spelling of a field path.

```bash
curl -i -X POST \
  http://localhost:8080/orders/00000000-0000-4000-8000-000000001842/reservation-failure

curl --fail-with-body -sS http://localhost:9200/checkout-lab/_search \
  -H 'Content-Type: application/json' --data-binary @- <<'JSON'
{
  "query": {
    "term": {
      "checkout.order_id": "00000000-0000-4000-8000-000000001842"
    }
  },
  "sort": [{ "@timestamp": "desc" }]
}
JSON
```

**Key points**
- Verify delivery with a search against the store, not just a local console read.
- Decode the runtime envelope before interpreting application fields.
- Map exact-match fields explicitly and query the indexed field path rather than guessing the source shape.

## Under the Hood

At startup, Boot's `LoggingApplicationListener` initializes logging as the environment becomes available. `LogbackLoggingSystem` uses the structured-console setting to configure a console appender with a `StructuredLogEncoder`. An appender is the component that sends a record to its destination; an encoder converts the record to bytes. Neither creates a connection to OpenSearch.

Boot also configures an observation registry with tracing support. An observation is the measured execution of an operation. For the synchronous request in this lab, `ServerHttpObservationFilter` starts the server observation, then opens its scope on the handling thread. Micrometer's tracing handler starts the server span when the observation starts and makes the span current when the observation scope opens. Brave's scope integration supplies `traceId` and `spanId` to SLF4J's mapped diagnostic context, or MDC, a map of strings associated with the current thread.

```mermaid
sequenceDiagram
    participant Req as Server observation filter
    participant Obs as Observation
    participant Trace as Micrometer Tracing and Brave
    participant MVC as Spring MVC
    participant App as Controller
    participant Log as Logback
    participant Out as stdout
    Req->>Obs: Start request observation
    Obs->>Trace: Extract incoming context and start server span
    Req->>Obs: Open observation scope
    Obs->>Trace: Make span current and populate MDC IDs
    Req->>MVC: Continue through the servlet filter chain
    MVC->>App: Invoke controller
    App->>Log: Log warning with fields
    Log->>Log: Encode fields and MDC
    Log->>Out: Write JSON line
    App-->>MVC: Return ResponseEntity with status 503
    MVC-->>Req: Apply status and unwind the filter chain
    Req->>Obs: Close observation scope
    Obs->>Trace: Restore previous span and MDC trace IDs
    Req->>Obs: Stop synchronous request observation
    Obs->>Trace: End server span
```
1. The filter starts the observation. The tracing handler extracts usable incoming trace context and starts a server span in that trace, or starts a new trace if there is no usable parent.
2. Opening the observation scope makes the span current and puts its IDs in MDC on the handling thread.
3. The filter continues the servlet filter chain, and Spring MVC invokes the controller while the scope is open.
4. The controller calls `ReservationFailureLog`, which emits a warning through SLF4J. The builder fields belong only to that event.
5. Logback encodes the fields and MDC and writes the JSON line to stdout on the request thread.
6. The controller returns a `ResponseEntity`, and Spring MVC applies its `503` status. This path does not await an OpenSearch acknowledgement, but a blocked console write can delay it.
7. When the chain unwinds, the filter closes the observation scope, including on an exception. Closing restores the prior span and MDC trace IDs.
8. For this synchronous request, the filter stops the observation after the scope closes; the tracing handler ends the server span.

When `atWarn()` is enabled, the SLF4J event builder collects the message and key-value pairs. Logback represents the delivered event as an `ILoggingEvent`. The encoder reads the event fields and MDC and applies the configured JSON names. If `WARN` is disabled, the builder can be a no-op. Java still evaluates ordinary arguments first: do not serialize an entire order to pass it to a disabled log call.

### Move context across a thread boundary

An executor accepts work on one thread and may run it later on another. An MDC-only wrapper is sufficient for an application-owned request ID when all you want is log correlation. Capture the submitting context before queuing; save the worker's context before installing it; restore the worker's context in `finally`. A plain `clear()` in `finally` loses any outer scope if execution is nested or runs on the caller.

```java
package com.example.orders;

import java.util.Map;

import org.slf4j.MDC;

final class RequestIdTasks {

    static Runnable wrong(Runnable task) {
        String requestId = MDC.get("requestId");
        return () -> {
            if (requestId != null) {
                MDC.put("requestId", requestId); // Wrong: leaves the ID on the worker.
            }
            task.run();
        };
    }

    static Runnable right(Runnable task) {
        String requestId = MDC.get("requestId");
        return () -> {
            Map<String, String> previous = MDC.getCopyOfContextMap();
            try {
                if (requestId == null) {
                    MDC.remove("requestId"); // Do not inherit an unrelated ID.
                } else {
                    MDC.put("requestId", requestId);
                }
                task.run();
            } finally {
                if (previous == null) {
                    MDC.clear();
                } else {
                    MDC.setContextMap(previous); // Restore the worker's prior scope.
                }
            }
        };
    }
}
```

Do not copy `traceId` and `spanId` as a substitute for tracing context. That makes logs look correlated while an outgoing client may start a different trace. For in-process work, use Spring's `ContextPropagatingTaskDecorator`, which captures and restores context through Micrometer's registered context accessors. Use the decorated executor explicitly for `@Async`. A pool created elsewhere or the default executor used by a `CompletableFuture` call does not pick up this configuration just because it exists.

```java
package com.example.orders;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.task.support.ContextPropagatingTaskDecorator;
import org.springframework.scheduling.annotation.EnableAsync;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;

@Configuration(proxyBeanMethods = false)
@EnableAsync
class LoggingWorkerConfiguration {

    @Bean("loggingWorker")
    ThreadPoolTaskExecutor loggingWorker() {
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(2);
        executor.setMaxPoolSize(4);
        executor.setQueueCapacity(32);
        executor.setTaskDecorator(new ContextPropagatingTaskDecorator());
        return executor;
    }
}
```

Call a Spring-managed method annotated `@Async("loggingWorker")` through its bean, not by calling it on `this`. Verify the IDs on the worker rather than assuming that arbitrary MDC keys propagate: an application-owned key needs its own registered accessor or an explicit wrapper. The decorator adds work per submission; it is not a reason to enqueue every log call.

For Kafka, a producer and a consumer can run in different processes. An executor snapshot cannot cross that boundary. Enable observation on the producer's `KafkaTemplate` and on the listener container, with a tracing-enabled observation registry on both sides. The producer injects trace context into record headers; the consumer extracts it and opens a listener scope. If the listener hands work to another pool, that is a second boundary and needs a decorated executor. A record without usable trace headers cannot be tied to the producer by copying its order ID.

### See It Yourself

Run the endpoint under a debugger and break at `ReservationFailureLog.inventoryUnavailable`. Inspect `MDC.getCopyOfContextMap()` before `log.atWarn()`: the request IDs are already present. Break at `ch.qos.logback.core.OutputStreamAppender.subAppend` and inspect the event's `getMDCPropertyMap()` and `getKeyValuePairs()`. The first contains scoped context; the second contains the fields from this call. The call stack still belongs to the request thread.

To verify restoration, use `submit` on a single-worker `ExecutorService` to run a wrapped task that captures a request ID, logs it, and throws. Observe the exception through its `Future`, then submit an unwrapped probe to the same worker. The probe must not see the first task's ID in MDC. For tracing, verify the current span as well as the rendered log on a decorated worker; an ID in the text alone is not proof that the tracing scope survived.

**Key points**
- Boot selects the encoder at startup; the request thread builds and writes each enabled console record.
- Trace correlation comes from the active span's scope, not from the JSON formatter.
- Capture context at submission, restore it after execution, and use transport headers across processes.

## Keep the Pipeline Useful Under Load

For Kubernetes, use a node collector such as Fluent Bit or Vector as a DaemonSet, which places a pod on each eligible node. Keep the application contract to one JSON record per line on stdout. The runtime writes container logs in its container-runtime format; the collector follows the node's container log files, decodes that format, parses the JSON, and adds approved Kubernetes metadata. A sidecar—a helper container in the same pod—is useful for an application that must write a private file or needs isolated routing. It costs resources per pod, so do not add one just to collect stdout.

`kubectl logs` shows logs still available through the node, not the central store's history. `--previous` can read the prior container instance if its logs are still available. The kubelet rotates container logs; a shipper that falls behind can lose unread data when old files disappear. These commands answer different questions:

```bash
kubectl logs -n checkout deployment/orders --all-pods=true --since=10m
kubectl logs -n checkout orders-abc123 -c orders --previous
kubectl logs -n observability daemonset/fluent-bit --since=10m
```

Replace `orders-abc123` with the pod you are investigating. The last command looks at a collector pod's own log; inspect the collector on the affected node when diagnosing a node-specific gap.

This diagram shows the intended behavior for a pipeline that handles bulk results per item. Verify the collector's behavior on partial success rather than assuming it retries individual items.

```mermaid
flowchart TD
    Node["Rotating node logs"] -->|Read retained lines| Queue["Bounded collector buffer"]
    Queue -->|Send batch| Store["Shared log store"]
    Store -->|Return item results| Results["Collector classifies results"]
    Results -->|Accepted items| Free["Release items"]
    Results -->|Temporary failures| Retry["Retry with backoff"]
    Retry -->|Keep pending| Queue
    Results -->|Invalid documents| Reject["Count rejections"]
    Node -->|Rotation removes unread lines| Gap["Delayed or lost records"]
    Queue -->|Full buffer pauses reads or drops records| Gap
```
1. The collector reads retained lines into its bounded buffer. An input checkpoint records a read position, not necessarily store acceptance.
2. The collector sends a batch. A successful HTTP response can still contain failed items, so it checks the item results.
3. The collector releases accepted items to free buffer space.
4. It keeps transient failures pending and retries with backoff and jitter within the configured limits.
5. It counts permanent rejections and can retain a safe, bounded diagnostic sample. Retrying unchanged data does not fix a mapping error.
6. A full buffer can delay reads or drop records, depending on policy. If reads pause, rotation can delete unread data at the node before the collector catches up.

A collector protects the request path from direct store calls, not from every slowdown. A synchronous console write can block if its output stops draining. A bounded nonblocking path can instead drop records. Test that trade-off. Also test what happens when a write succeeds but its response is lost: a retry can duplicate a record. Do not deduplicate by order ID and action; separate attempts can legitimately share both.

### Choose the stack and the searchable fields

Fluent Bit and Vector can collect and transform records on nodes. Use Logstash when you need a separate processing tier for more involved parsing or routing and can operate the extra hop. OpenSearch or Elasticsearch makes ad hoc field searches convenient but charges in storage, indexing work, and cluster operations. Loki indexes labels, which are values that select streams; keep them bounded, such as service and environment, and parse JSON for the order ID after narrowing the streams and time range. CloudWatch Logs is a managed choice on AWS when you prefer native IAM and less cluster operation; price ingestion, retention, and query scanning for your workload.

For OpenSearch, start with timestamp, service, environment, and action. Add exact-match `keyword` fields for IDs you actually query, as the lab does. The number of distinct values is called cardinality. An order ID has high cardinality: keeping it searchable in one field costs index space, but that is different from creating an index, shard, or Loki stream for each order. Measure that field's value against its cost. Keep display-only fields in the stored record without indexing them where practical; restrict dynamic mappings so arbitrary input cannot create new fields.

### Set a budget and protect rare failures

Cut accidental `DEBUG` and repeated routine success logs before cutting failure evidence. Start with package levels so a noisy client does not force you to turn off warnings for the entire service. Merge this mapping into the existing `logging` section:

```yaml
logging:
  level:
    root: INFO
    "com.example.orders.client": WARN
```

Next, measure bytes by service and action. Sample high-volume successful events or replace them with counters. For a repeated failure storm, retain the first examples and periodic representatives, count the suppressed occurrences, and keep unfamiliar failure categories and rare outcomes. Do not apply one random drop rate to every severity. Trace sampling and log filtering are separate controls; do not discard failure logs just because their traces were not exported.

Roll indexes over by age or size. For example, use OpenSearch Index State Management to keep recent data on fast hot storage, move older data to a cheaper warm tier, and delete it after an agreed retention period. Set separate policies for high-volume diagnostics and approved longer-lived evidence. Give the collector write-only access to its destinations and give teams read access only to the indexes they need; use separate index patterns when isolation matters. Track queue usage, retries, rejections, and end-to-end lag with a synthetic event. Track event time separately from ingestion time so delayed batches do not look like fresh incidents.

**Key points**
- Run a collector per node by default; local log visibility is not central retention.
- Index the filters you use, but never make high-cardinality IDs into per-order indexes or stream labels.
- Cut noise first, preserve rare failures, and make retention, access, and loss measurable.

## What Centralized Logging Is NOT

```mermaid
flowchart TD
    Need["Question to answer"] -->|What did the service observe| Logs["Central logs"]
    Need -->|Which operation called which| Trace["Distributed trace"]
    Need -->|Did the business change commit| Audit["Durable audit record"]
    Need -->|Can I inspect the whole request| Fields["Approved fields only"]
```
1. Start with the `Question to answer`; choose the evidence that can actually answer it.
2. `What did the service observe` calls for `Central logs`, which show the records the service emitted and the pipeline retained.
3. `Which operation called which` calls for a `Distributed trace`, which links operations by their parent relationships.
4. `Did the business change commit` calls for a `Durable audit record`, written with guarantees appropriate to that obligation.
5. `Can I inspect the whole request` leads to `Approved fields only`. Select the minimum data needed for the operational question.

### Not a Trace Reconstructed From Timestamps

Two attempts can overlap, and clocks can disagree. A matching order ID and nearby timestamps are clues, not proof that one operation caused another. Use the trace ID to narrow a search and the trace's span relationships to establish the recorded call path.

### Not a Durable Audit Trail

A console record can disappear during a crash or be written before a transaction rolls back. If you need to prove a refund committed, tie the audit record to the committed change and design its access, retention, and delivery guarantees separately.

### Not a Copy of the Request

A request header can contain a credential and an exception message can include a dependency's response body. Collector redaction is a second check; it cannot erase a secret already written to a node log. Use an allowlist at emission.

```java
package com.example.orders;

import java.util.UUID;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

final class CheckoutLogExamples {

    private static final Logger log =
            LoggerFactory.getLogger(CheckoutLogExamples.class);

    void rejectedWrong(String authorization, String body) {
        log.warn("Rejected checkout: authorization={}, body={}",
                authorization, body); // Wrong: writes credentials and request data.
    }

    void rejectedRight(UUID orderId) {
        log.atWarn()
                .addKeyValue("event.action", "checkout.rejected")
                .addKeyValue("checkout.order_id", orderId.toString())
                .log("Checkout rejected");
    }
}
```

**Key points**
- Logs record observations; traces connect operations; audit records have separate guarantees.
- Allowlist fields before writing them, and treat exception details as data that can leak.

## Putting It All Together

Start with the ticket's order ID and UTC window. Search by `checkout.order_id` and add a range filter on `@timestamp` using the time you actually ran the lab. A half-open range—`gte` the start and `lt` the end—lets adjacent windows meet without counting the same boundary record twice. For a real incident, filter to `orders` and `inventory`, then narrow to the failing `trace.id` if the same order has overlapping attempts. The lab has no `inventory` service, so finding just the `orders` observation is correct.

```mermaid
flowchart TD
    Ticket["Order ID and UTC window"] -->|Apply filters| Search["Central search"]
    Search -->|Records found| Compare["Compare observations"]
    Compare -->|Same trace and dependency evidence| Investigate["Investigate stock database"]
    Search -->|Expected record missing| Health["Check source, collector and store"]
    Health -->|Correct filter or retry after lag| Search
```
1. Take the `Order ID and UTC window` and `Apply filters` in `Central search`.
2. If `Records found`, `Compare observations`. An inventory timeout and an orders warning tell you different things.
3. With `Same trace and dependency evidence`, `Investigate stock database`. Without that evidence, report the call failure without claiming a database cause.
4. If an `Expected record missing`, `Check source, collector and store`: verify the app emitted it, the collector parsed and forwarded it, and the store accepted it.
5. `Correct filter or retry after lag` returns you to `Central search`. If evidence was lost, record the gap rather than treating it as a successful request.

Test the third hop, not just the happy path. With the lab running, stop `opensearch`, send another request with a different valid order UUID, and inspect `docker compose logs fluent-bit` for delivery errors. Start `opensearch` again and repeat the search for that UUID. Note whether it arrives late or never appears. The lab does not configure a persistent collector buffer, so this exercise measures the behavior you actually configured rather than promising recovery. If the store is healthy but the order query is empty, search for documents with an `exists` filter on `docker_log_line`, check collector errors, and verify the mapping before blaming rotation.

When you can describe this setup in an interview, name the path and its limits: stdout to the runtime, collector to OpenSearch, exact-match fields for incident queries, trace scope for correlation, and bounded retention at every stage. Say what you tested and what you would change for production. In particular, a local forwarding demo is evidence that the pipeline works, not evidence that it can sustain your peak rate.

**Key points**
- Search by business ID and time, then narrow by trace ID. Use span relationships or an attempt ID when retries share a trace.
- Diagnose a missing record stage by stage before drawing a conclusion.
- Test both healthy delivery and a controlled store outage, and report what recovered.
