# Structured Logging and Correlation Ids

At 10:14, a customer tells support that `GET /orders/42` failed. The application logged `Order lookup failed` six times that minute. The logs do not say which failure belongs to that customer, and the same order was requested twice. An order number identifies a record, not an attempt to read it.

Your first fix is to put more detail in the message: `Order 42 failed in 73 ms`. That helps when you read one line, but a search tool still has to pull the order number and duration out of prose. Changing the message can break the search, and neither value tells you which lines came from the same request.

A better fix is to give each event named fields. Keep `Order lookup failed` as the message, but record the event name, order number, and elapsed time separately. Write each record as one line of JSON, a text format that represents names and values, so the search tool can parse the fields without understanding the sentence.

Then give each incoming request a correlation ID: an opaque token that identifies one request attempt in this application. In this sample, attach it to application log records emitted on the request thread while the filter’s MDC scope is active, and set the `X-Request-Id` response header at the start of that scope. Now support can hand you one value, and you can find the records for that attempt even when hundreds of requests overlap.

**Structured logging records events as named fields, and a correlation ID is a shared field value that lets you find records from the same operation.**

## Start With the Search You Need

A log event records something that happened at a particular time. A log level, such as `INFO` or `WARN`, classifies the event by importance. The message explains it to a person. The fields answer questions a search tool should be able to ask without parsing that message.

For the order endpoint, use `event=order_lookup` to identify the kind of event, `orderId=42` to identify the order, and `outcome=found` or `outcome=not_found` to record the result. Call the duration `elapsedMs` so its unit is visible in the field name. Time the lookup itself. Do not label that measurement as the duration of the whole HTTP request.

```mermaid
flowchart LR
    A["Support ticket"] --> B["Request ID"]
    B --> C["Matching records"]
    C --> D["Event and outcome"]
```

1. The **Support ticket** contains the ID copied from the response, so an engineer does not need to guess which attempt failed.
2. The **Request ID** becomes an exact-match search on the `requestId` field, not a substring search on the message.
3. **Matching records** show what the application recorded for that attempt. Filter on the application as well if the search spans multiple services.
4. **Event and outcome** tell you what happened in each record. A lookup result does not by itself prove what response reached the client.

Choose field names before you add them to every endpoint. `requestId` should always mean the request attempt, never the order number or a customer identifier. `event` should have a small, predictable set of values such as `order_lookup`. `outcome` should use the same spelling across paths that perform the same operation. That agreement is what makes a saved search survive changes to the message.

There are two sources of fields in this lesson. A field such as `orderId` belongs to one event, so the code that emits the event supplies it. A field such as `requestId` belongs to the entire request, so the code at the HTTP boundary supplies it once. Requiring every method to pass the ID to every logger would turn a logging convention into a parameter on business methods. The trade-off is that implicit request context has a lifetime you must manage explicitly.

The ID tells you what to group, not how to sort it causally. Timestamps help you reconstruct a timeline, but records can share a timestamp, and systems can ingest them in a different order from the one in which they were emitted. If the difference between “lookup started” and “lookup completed” matters, record that distinction in the events rather than inferring it from timestamps.

**Key points**
- Keep messages readable and put searchable values in named fields.
- Use `requestId` for an attempt and `orderId` for a business record.
- Name the unit and scope of every duration you log.

## Build It at the HTTP Boundary

Use Spring Boot’s Web MVC starter and its default logging setup. Web MVC routes incoming servlet requests to application code. A servlet filter wraps that processing: it can do work before passing the request down the chain and do cleanup after the chain returns. The chain includes any later filters and, for a routed request, the controller that handles it.

SLF4J is the logging API the application calls. Its mapped diagnostic context, or MDC, holds string key-value pairs associated with the current thread in the default Logback setup. Logback is the implementation that receives the logging calls and writes the records. Put the request ID in the MDC, and add fields such as `orderId` directly to the individual logging call.

```mermaid
flowchart LR
    A["HTTP request"] --> B["Request ID filter"]
    B --> C["Set MDC entry and response header"]
    C --> D["Continue servlet chain"]
    D -->|Matching order request| E["Order controller"]
    E --> F["JSON lookup record"]
    E -->|Controller returns| G["MVC handles return value"]
    D -->|Chain returns or throws| H["Restore MDC in finally"]
```

1. The **HTTP request** enters the servlet filter chain before the order handler runs.
2. The **Request ID filter** creates an ID, puts it in the MDC, and sets `X-Request-Id` on the response.
3. The filter **continues the servlet chain**. Logging calls on this thread can read `requestId` while the filter’s MDC scope is active.
4. For a matching request, the **Order controller** looks up the order and logs fields specific to that lookup.
5. The **JSON lookup record** combines those event fields with the request ID and is written to the console.
6. When the controller returns normally, **MVC handles the return value** by applying the selected status and writing the body, if present. This does not guarantee delivery to the client.
7. The filter **restores MDC in `finally`** when the chain returns or throws, whether or not MVC has written a response.

Put the following classes under the application’s root package. The Web MVC starter supplies the servlet and Spring APIs used here. The sample keeps two orders in memory so you can study the logs without running a database.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}
```

The filter deliberately ignores an incoming `X-Request-Id` header. At a public boundary, the application owns the identifier it writes and returns. A caller can retry with the same input header, but the application still assigns a fresh ID to each attempt. `UUID.randomUUID()` gives the application a random UUID without requiring a shared counter.

```java
package com.example.orders;

import java.io.IOException;
import java.util.UUID;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

import org.slf4j.MDC;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class RequestIdFilter extends OncePerRequestFilter {

    private static final String MDC_KEY = "requestId";
    private static final String HEADER_NAME = "X-Request-Id";

    @Override
    protected void doFilterInternal(HttpServletRequest request,
            HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {

        String previousId = MDC.get(MDC_KEY);
        String requestId = UUID.randomUUID().toString();
        MDC.put(MDC_KEY, requestId);

        try {
            response.setHeader(HEADER_NAME, requestId);
            chain.doFilter(request, response);
        } finally {
            // Restore only the key this filter owns, even if the chain throws.
            if (previousId == null) {
                MDC.remove(MDC_KEY);
            } else {
                MDC.put(MDC_KEY, previousId);
            }
        }
    }
}
```

`@Order` places this bean early among Spring Boot’s registered filters; it does not place it ahead of the server’s HTTP parser or an upstream proxy. `OncePerRequestFilter` helps prevent repeated filter execution within a dispatch, which is a pass through the servlet processing chain. This example covers the initial, synchronous dispatch. By default, the filter does not participate in separate asynchronous or error dispatches.

The controller adds event fields through SLF4J’s fluent logging API, which builds an event by chaining method calls. `log(...)` emits it. `System.nanoTime()` measures the elapsed interval; unlike a wall-clock timestamp, its absolute value does not mean anything to the reader. Conversion to whole milliseconds can produce `0` for this in-memory lookup.

```java
package com.example.orders;

import java.util.Map;
import java.util.concurrent.TimeUnit;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    private static final Logger LOGGER =
            LoggerFactory.getLogger(OrderController.class);

    private final Map<Long, OrderView> orders = Map.of(
            42L, new OrderView(42L, "READY"),
            43L, new OrderView(43L, "PACKED"));

    @GetMapping("/orders/{id}")
    public ResponseEntity<OrderView> getOrder(@PathVariable("id") long orderId) {
        long start = System.nanoTime();
        OrderView order = orders.get(orderId);
        long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);

        LOGGER.atInfo()
                .addKeyValue("event", "order_lookup")
                .addKeyValue("orderId", orderId)
                .addKeyValue("outcome", order == null ? "not_found" : "found")
                .addKeyValue("elapsedMs", elapsedMs)
                .log("Order lookup completed");

        return order == null ? ResponseEntity.notFound().build()
                : ResponseEntity.ok(order);
    }

    public record OrderView(long id, String status) {
    }
}
```

A missing order is a normal result for this example, so it stays at `INFO`. Also note the event’s position: the controller writes it before Spring serializes the body. If serialization fails, `outcome=found` is still true. What would be false is an event claiming the request succeeded at that point.

In `src/main/resources/application.yml`, select Logstash JSON for console logs. Here `logstash` names the output format. You do not need a Logstash server or a Logstash encoder dependency to use Spring Boot’s built-in formatter.

```yaml
spring:
  main:
    banner-mode: "off"

logging:
  structured:
    format:
      console: logstash
```

Turning off the banner removes one source of non-JSON startup text. The setting formats events handled by the configured console appender, not arbitrary output from `System.out.println` or another process. If you replace Boot’s default logging configuration with your own Logback configuration, do not assume it will honor the structured format setting: your console appender must use the structured encoder.

**Key points**
- Generate a request ID at the HTTP boundary and return it in the response header.
- Keep request-wide fields in the MDC and event-specific fields on the logging call.
- Restore or remove the MDC entry in `finally`.
- Describe what the event actually measured, not what you hope happened later.

## Under the Hood

When you start this application, Spring Boot configures logging before the application context finishes creating its beans. The `logging.structured.format.console` setting selects a concrete output format for the default console logging setup. With Logback, the console appender is the destination for log events, and Boot’s `StructuredLogEncoder` converts those events into formatted bytes. Spring discovers `RequestIdFilter` as a bean and registers it with the embedded servlet server. Spring MVC discovers the `@GetMapping` and registers the handler mapping for `/orders/{id}`. Those pieces are built at startup, not rebuilt for every request.

At run time, a Tomcat request thread enters the filter. The diagram follows an enabled `INFO` call through the default synchronous console path. An encoder turns an event into bytes; an appender sends those bytes to a destination.

```mermaid
sequenceDiagram
    participant F as Request ID filter
    participant C as Order controller
    participant L as Logback logger
    participant A as Console appender
    participant E as JSON encoder
    F->>F: Put ID in MDC, then set response header
    F->>C: Continue through MVC
    C->>L: Emit order lookup
    L->>A: Pass logging event
    A->>A: Prepare event and capture MDC
    A->>E: Encode event using its MDC map
    E-->>A: Return JSON bytes
    A->>A: Write to stdout
    C-->>F: Return through MVC
    F->>F: Restore MDC
```

1. The **Request ID filter** puts the ID in a thread-local map and sets the response header. A thread-local value belongs to the running thread, not to the request object.
2. The **Request ID filter** continues the servlet chain. Spring MVC’s `DispatcherServlet` uses the registered mapping to reach the **Order controller** on the same thread in this example.
3. The **Order controller** calls `log(...)` on the SLF4J builder. With `INFO` enabled, the message and attached key-value pairs are passed to the **Logback logger**.
4. The **Logback logger** passes the event to the **Console appender** attached to the root logger in Boot’s default configuration. The event contains logging metadata and the fields attached to this call.
5. The **Console appender** calls `prepareForDeferredProcessing()` before encoding. This captures the MDC on the calling thread if the event has not already captured it. The **JSON encoder** reads the MDC map from the event.
6. The **JSON encoder** returns bytes for a newline-terminated JSON record containing the message, metadata, event fields, and MDC fields.
7. The **Console appender** writes those bytes to **stdout**, the process’s standard output stream. No separate logging worker or remote collector is required for this path.
8. The **Order controller** returns its `ResponseEntity`. Spring MVC handles the status and body before control returns through the chain to the **Request ID filter**.
9. The **Request ID filter** restores or removes the `requestId` entry. This cleanup happens even if the remainder of the chain throws instead of returning normally.

### Where the Fields Live

`org.slf4j.MDC` delegates to the logging provider’s context adapter. For Logback, that adapter is `ch.qos.logback.classic.util.LogbackMDCAdapter`. Its context is backed by thread-local maps. Two requests on different threads can both set `requestId` without overwriting one another. A second request on the **same** thread can see a value left by the first if the first request did not clean up. Thread-local storage provides isolation between threads, not between jobs executed by one thread.

The values passed to `addKeyValue(...)` are not entries in that map. They travel with the one event created from the builder. Logback’s `ch.qos.logback.classic.spi.ILoggingEvent` exposes these values through `getKeyValuePairs()` and exposes the context through `getMDCPropertyMap()`. The distinction matters: putting `orderId` in the MDC would put it on unrelated later events on the thread. Keeping it on the lookup event makes the scope match its meaning.

`org.springframework.boot.logging.logback.StructuredLogEncoder` formats the event rather than chopping up the message. For this format, `requestId` comes from the MDC as a string, while the `long` passed for `orderId` is written as a JSON number. The message remains a readable sentence. This separation is why a search on `event=order_lookup` still works after you change `Order lookup completed` to `Read order`.

A disabled level changes the path. If `INFO` is disabled for the controller logger, SLF4J’s `atInfo()` returns a no-operation builder. There is no order lookup record to format or write. Java still evaluates the method arguments you pass to that builder; an expensive expression in `addKeyValue(...)` is not free merely because the event is disabled.

### See It Yourself

Run the packaged application with console output redirected to `orders.log`. In another terminal, request an existing order and a missing one. The commands use `curl` to send HTTP requests and `jq` to select JSON fields; no log server is needed.

```bash
# First terminal: use the path to your packaged application.
java -jar target/orders.jar > orders.log 2>&1
```

```bash
# Second terminal: save the headers without printing either body.
curl -sS -D found.headers -o /dev/null http://localhost:8080/orders/42
curl -sS -D missing.headers -o /dev/null http://localhost:8080/orders/999

request_id=$(
  awk 'tolower($1) == "x-request-id:" {
    sub(/\r$/, "", $2)
    print $2
  }' found.headers
)

test -n "$request_id" &&
  jq -c --arg id "$request_id" \
    'select(.requestId == $id) | {event, orderId, outcome, elapsedMs, requestId}' \
    orders.log
```

The first response should have status `200`, the second `404`, and their headers should contain different IDs. The `jq` command projects the fields for the first request only. Use the second header file to repeat the search and compare the outcomes. For a debugger walkthrough, set breakpoints at `MDC.put(...)`, the controller’s logging call, and `finally`. On the synchronous path, check the thread at all three stops and inspect `MDC.get("requestId")` before and after cleanup.

**Key points**
- Startup configures the logging destination and encoder; each enabled call supplies a new event.
- The event’s fields and the thread’s MDC are separate inputs to formatting.
- The default console path writes on the calling thread, so writing logs is part of request cost.
- Search with the actual response ID to verify the contract from HTTP to JSON.

## Keep Correlation Correct Under Load

The easy case is one request, one thread, one successful lookup. Under load, the same server thread handles many requests over time. Applications also submit work to executors, which accept tasks and run them on worker threads. Those are two distinct hazards: stale context on a reused thread and missing context on a different one.

```mermaid
flowchart TD
    A["Request code"] --> B{"Logging directly in the active filter scope?"}
    B -->|Yes| C["Use filter context"]
    B -->|No, handing off work| E["Capture ID before submitting"]
    E --> I["Submit wrapped task"]
    C --> D["Filter restores MDC when the chain exits"]
    I -->|Request path| D
    I -->|If task runs| F["Install ID on executing thread"]
    F --> G["Run task"]
    G --> H["Restore prior ID at task exit"]
```

1. For a direct logging call on the request thread while the filter’s scope is active, use the existing MDC entry.
2. For a task handoff, capture the ID on the submitting thread before submitting the wrapper. Even the same pooled thread can run the task later, after the original scope has ended.
3. If the task runs, save the executing thread’s prior `requestId` and install the captured value. If no ID was captured, temporarily remove that key.
4. Run the task and restore the prior `requestId` in `finally`, even if the task throws.
5. The filter restores its own MDC entry when the request chain returns or throws, regardless of whether the submitted task runs.

The wrong boundary code looks plausible in a single-request demo. It writes an ID and immediately runs the work. The missing `finally` does not change the event it just wrote; it changes what unrelated work on that thread can see later. In the same example, `submitWithoutContext` has the opposite problem: on a different worker thread, the ID set by the caller is not available just because the task was submitted from inside the request.

```java
package com.example.orders;

import java.util.concurrent.Executor;

import org.slf4j.MDC;

public final class UnsafeRequestLogging {

    public void runWithId(String requestId, Runnable request) {
        MDC.put("requestId", requestId); // Wrong: no restoration on exit.
        request.run();
    }

    public void submitWithoutContext(Executor executor, Runnable task) {
        executor.execute(task); // Wrong when the task logs on another thread.
    }
}
```

Use the filter’s `finally` for the request boundary. For an executor handoff you own, make the transfer explicit. This wrapper intentionally copies only `requestId`, not every MDC entry; adding new context fields elsewhere does not make them eligible for transfer.

```java
package com.example.orders;

import java.util.concurrent.Executor;

import org.slf4j.MDC;

public final class RequestIdTasks {

    public void submit(Executor executor, Runnable task) {
        String capturedId = MDC.get("requestId"); // Read on the submitting thread.

        executor.execute(() -> {
            String previousId = MDC.get("requestId");
            setRequestId(capturedId);
            try {
                task.run();
            } finally {
                setRequestId(previousId); // Restore on whichever thread ran it.
            }
        });
    }

    private static void setRequestId(String requestId) {
        if (requestId == null) {
            MDC.remove("requestId");
        } else {
            MDC.put("requestId", requestId);
        }
    }
}
```

This wrapper is for a task you intend to correlate with the originating request. A nightly reconciliation job should have its own job ID, not the ID of whichever HTTP request happened to trigger scheduling. The wrapper leaves rejection handling to the executor. A rejection policy can throw, discard the task, or run it on the caller, as `ThreadPoolExecutor.CallerRunsPolicy` does when the executor is not shut down. If the task runs on the caller, the wrapper still restores the caller’s prior `requestId`.

Virtual threads do not change the rule. A virtual thread has its own thread-local state; a task running on a different virtual thread does not automatically get this Logback MDC. Also treat a separately dispatched servlet error as a separate boundary: the filter has already unwound, and this sample does not promise an ID on logs emitted during that dispatch. If you need that coverage, retain the generated ID on the servlet request and deliberately reinstall and clean it up around each dispatch you support.

### Where Volume Hurts

Each enabled event takes CPU to build and encode and produces bytes that must go somewhere. The synchronous appender can make the request thread wait when the output destination is slow. An asynchronous appender moves writing to another thread through a queue, but a queue only absorbs a temporary mismatch between production and consumption. When it fills, the configuration determines whether producers wait or records are lost. Do not promise that logging is both lossless and costless during an outage.

Start with events you can act on. Do not log the same exception at every layer and then again at the request boundary. A wave of failures can make that repetition dominate the very output you need to search. Keep fields bounded too: an order number is useful; the serialized request body may contain credentials, personal data, or enough text to swamp the useful records. JSON escapes strings; it does not make them safe to retain.

One request can produce several records with the same ID, but many requests produce many distinct IDs. That is high cardinality: the field can have a very large number of distinct values. Keep the ID searchable in log records, but do not use it to create a separate stream, partition, or metric series per request. Check how your log storage treats fields before enabling indexing indiscriminately.

**Key points**
- Clean up thread-local state even when a request or task fails.
- Copy only the context you need, at the point where work crosses threads.
- Slow log output can delay requests; a queue only changes how overload is handled.
- Bound log volume and field sizes before traffic forces the issue.

## What Structured Logging and Correlation Ids Are NOT

```mermaid
flowchart TD
    A["Operational question"] --> B["What did this attempt log?"]
    A --> C["Where did the time go?"]
    A --> D["Is this caller allowed?"]
    B --> E["Field search by request ID"]
    C --> F["Trace and timed operations"]
    D --> G["Authentication and authorization"]
```

1. The **Operational question** determines what evidence you need. Do not reach for a request ID just because it is easy to copy.
2. **What did this attempt log?** leads to **Field search by request ID**. It retrieves records the application chose to emit, without assuming anything about their message text.
3. **Where did the time go?** leads to **Trace and timed operations**. A trace records related operations and their timing, which lets you distinguish work done in different parts of the system.
4. **Is this caller allowed?** leads to **Authentication and authorization**. Authentication establishes who the caller is; authorization decides what that caller may do. Neither decision comes from a correlation ID.

### Not JSON Wrapped Around a Sentence

A record can be valid JSON and still force you to parse prose. In the first method, the formatter gets one message with order and outcome values embedded in it. In the second, it gets those values as data. If an incident search depends on the phrase `produced outcome`, it is tied to the wording, not the event.

```java
package com.example.orders;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public final class LookupLogExamples {

    private static final Logger LOGGER =
            LoggerFactory.getLogger(LookupLogExamples.class);

    public void messageOnly(long orderId, String outcome) {
        LOGGER.info("Order {} lookup produced outcome {}", orderId, outcome);
    }

    public void separateFields(long orderId, String outcome) {
        LOGGER.atInfo()
                .addKeyValue("event", "order_lookup")
                .addKeyValue("orderId", orderId) // The formatter gets a number.
                .addKeyValue("outcome", outcome)
                .log("Order lookup completed");
    }
}
```

### Not a Distributed Trace

Sharing an ID between two services can help you find logs in both. It does not record which operation called which, when their work overlapped, or how much time each spent waiting. A trace represents those relationships using timed operations called spans. Keep your request ID if support uses it as a receipt, but do not manufacture a `traceId` field from it. If tracing is added later, use distinct field names for the two identifiers.

### Not Proof of Identity

Anyone who can read the response header can repeat its value. Do not let possessing an ID grant access to an order, its logs, or any other record. At a public boundary, generating your own ID also prevents callers from choosing arbitrary log values or deliberately reusing an ID across requests. If a trusted gateway must supply the ID, accept it only through that controlled path, validate its shape and length, and establish who replaces invalid values. The header is still not a credential.

**Key points**
- JSON is an encoding; useful structure comes from fields with stable meanings.
- A correlation ID groups records but does not describe dependencies or timing.
- Treat an ID as a lookup key, never proof that a caller is allowed to do something.

## Putting It All Together

Suppose support gives you the response ID for the missing order. Search that exact ID in the order service’s logs. The expected lookup event has `orderId=999` and `outcome=not_found`. The `404` from your HTTP check confirms what the client received in that run. Together those facts show that a lookup completed without a matching order. They do not show why the order was missing, and the lookup duration says nothing about time spent before or after it.

```mermaid
flowchart TD
    A["Response request ID"] --> B["Search order service logs"]
    B --> C{"Matching records?"}
    C -->|Yes| D["Read event and outcome"]
    D --> E["Compare with HTTP result"]
    C -->|No| F["Check logging path"]
```

1. **Response request ID** is the value returned to the client, not the order number or a header the client supplied.
2. **Search order service logs** means matching `requestId` exactly in the right application and time window.
3. **Matching records?** distinguishes between having evidence from this service and having no evidence from the current search.
4. On the yes branch, **Read event and outcome** means checking that the expected lookup took place and what it found.
5. **Compare with HTTP result** means keeping the application event separate from the status the client observed. A found order followed by a `500` points you beyond the lookup.
6. On the no branch, **Check logging path** means checking whether the request reached the filter, the needed event was enabled and emitted, and the output reached the place you searched. No match is not proof the request never ran.

Before depending on this in production, exercise a successful lookup, a missing order, and a request that fails after entering the filter. Check that the response header agrees with the ID on any records emitted inside the filter’s scope, and check that the failed request’s ID is absent from unrelated work. Then run overlapping requests and compare each response with its records. A single successful request demonstrates formatting; overlap and failure exercise the boundaries that protect correlation.

One final check: make sure support can retrieve the ID from the response they actually see. If a proxy generates its own error before forwarding the request, the application cannot attach a header to that response. If the proxy strips the application’s header, the application may have logged the right ID and still leave support with nothing to search. Verify the contract through the same route customers use.

**Key points**
- Verify the response header and log field together, through the real HTTP path.
- Test overlap and failure, not just the successful single-request case.
- Treat each event as evidence of one operation, not a complete account of the request.
