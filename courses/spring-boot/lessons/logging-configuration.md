# Logging Configuration

A support ticket says checkout stopped accepting orders at 10:17. You find a line that says `Something went wrong`, but it doesn’t name the operation, identify the affected checkout attempt, or say whether the caller could retry. The line proves the application was running. It doesn’t help you decide what to do.

On your laptop, you turn on `DEBUG` for the entire application. Now Spring and the libraries it calls produce so much output that the checkout decision is harder to find. You needed more detail from one part of the application, not more detail from every part.

You change the checkout code to record a decision with a stable event name and an opaque attempt ID. You leave normal application output at `INFO` and enable `DEBUG` for the checkout package only when you need to inspect a decision.

The next time a ticket arrives, the operator finds `checkout_rejected` and sees `reason=EMPTY_CART`. On a development instance, you can follow the same attempt back to `checkout_evaluated` and see the item count used in the decision. The application didn’t need a different build; it needed a different setting.

**Logging configuration is the set of rules that determines which events an application records, how it formats them, and where it sends them.**

## Choose What to Record

A *log event* is a record that the application reports at a particular point in execution. It has a level, a logger name, and a message; it can also carry values or an exception. A *logger* is the named object your code calls to report an event. The usual convention is to name it after the class that owns it, such as `com.example.checkout.CheckoutService`. That convention lets you change logging for one class or a whole package without changing the code.

A *level* expresses how important an event is to the reader. From least to most severe, the levels used here are `TRACE`, `DEBUG`, `INFO`, `WARN`, and `ERROR`. A *threshold* is the minimum level a logger accepts. An `INFO` threshold accepts `INFO`, `WARN`, and `ERROR` and rejects `DEBUG` and `TRACE`. `OFF` is a configuration value that disables the logger; it is not a level you write an event at.

```mermaid
flowchart LR
    C["Checkout decision"] --> D["DEBUG evaluation"]
    C --> I["INFO outcome"]
    D --> T["INFO threshold"]
    I --> T
    T -->|DEBUG rejected| N["No output"]
    T -->|INFO accepted| O["Console output"]
```

1. **Checkout decision** produces two candidates: **DEBUG evaluation** describes the input to the decision, and **INFO outcome** describes the result.
2. **DEBUG evaluation** reaches **INFO threshold**. Because `DEBUG` is below `INFO`, it is rejected and produces **No output**.
3. **INFO outcome** reaches the same **INFO threshold**. It is accepted and reaches **Console output**, the destination configured for this example.

Use `TRACE` for detail finer than you would normally need to diagnose a problem. Use `DEBUG` for facts that explain a branch or calculation, such as the item count before checkout validation. Neither is a good place to put sensitive data: an operator can enable both without rebuilding the application.

Use `INFO` for events that are useful during ordinary operation. In this example, the checkout outcome is the event support needs. An expected rejection, such as an empty cart, is not a system failure. Whether to keep every successful outcome at `INFO` depends on traffic and who actually uses the record. A busy endpoint may be better served by a count of outcomes and a smaller set of diagnostic events.

Use `WARN` when something is abnormal but the operation can continue or recover. For example, an optional source of delivery estimates might be unavailable while checkout continues without an estimate. Use `ERROR` when an operation fails unexpectedly and the team needs enough information to investigate. A client receiving an HTTP `400` does not, by itself, justify a `WARN` or `ERROR` in the application.

Give the event a searchable name, such as `checkout_rejected`, and put changing values after it. `checkout_rejected attemptId={} reason={}` is easier to search than a sentence whose wording varies by branch. The braces are *placeholders*: the logging API accepts the values separately and supplies them when it formats the message. A field written as `reason=EMPTY_CART` in a message is still text; it does not automatically become a distinct field in a log collector.

**Key points**
- A level describes the event; a threshold controls whether the logger accepts it.
- Choose levels by what the reader needs to know, not by which HTTP status the caller gets.
- Use stable event names and safe values that explain an outcome.

## Configure a Checkout Application

The checkout code calls *SLF4J*, a logging facade: an API that gives application code a common interface for writing logs. *Logback* is the logging backend: the implementation that evaluates levels, creates log events, and writes them to destinations. A normal Spring Boot application using `spring-boot-starter-webmvc` gets the default logging setup through the starter dependencies. With that setup, use SLF4J imports in your application and let Boot configure Logback. You do not need to add a second backend.

For this example, create a Maven Spring Boot project with `org.springframework.boot:spring-boot-starter-webmvc` and Java 25. Put the following classes in `com.example.checkout`. The endpoint accepts an item count and assigns a fresh attempt ID itself. The ID isn’t an account number, a session ID, or a credential. This example evaluates only the request; it does not charge a payment or create an order.

```mermaid
flowchart LR
    R["POST /checkout/check?items=..."] --> C["CheckoutController"]
    C -->|attempt ID and item count| S["CheckoutService"]
    S -->|boolean decision| C
    C -->|false: zero or negative items| X["400 with attempt ID"]
    C -->|true: positive items| A["200 with attempt ID"]
    S --> L["SLF4J logger"]
    L --> B["Logback"]
```

1. **POST checkout check** sends an item count to **CheckoutController**.
2. **CheckoutController** assigns an attempt ID and calls **CheckoutService** to evaluate the request.
3. **CheckoutService** rejects zero items, so the controller returns **400 with attempt ID**. With a positive count, it returns **200 with attempt ID**. Negative counts are rejected too, for a different reason.
4. On either path, **CheckoutService** reports the evaluation and outcome to the **SLF4J logger**. The **SLF4J logger** uses **Logback** to handle those calls in this application. Returning an HTTP response and accepting a log event are separate decisions.

```java
package com.example.checkout;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CheckoutApplication {

    public static void main(String[] args) {
        SpringApplication.run(CheckoutApplication.class, args);
    }
}
```

```java
package com.example.checkout;

import java.util.UUID;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

@Service
public class CheckoutService {

    private static final Logger logger =
            LoggerFactory.getLogger(CheckoutService.class);

    public boolean accepts(UUID attemptId, int itemCount) {
        logger.debug("checkout_evaluated attemptId={} itemCount={}",
                attemptId, itemCount);

        if (itemCount <= 0) {
            String reason = itemCount == 0 ? "EMPTY_CART" : "INVALID_ITEM_COUNT";
            logger.info("checkout_rejected attemptId={} reason={}", attemptId, reason);
            return false;
        }

        logger.info("checkout_accepted attemptId={}", attemptId);
        return true;
    }
}
```

```java
package com.example.checkout;

import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CheckoutController {

    private final CheckoutService checkoutService;

    public CheckoutController(CheckoutService checkoutService) {
        this.checkoutService = checkoutService;
    }

    @PostMapping("/checkout/check")
    public ResponseEntity<CheckoutCheck> check(@RequestParam("items") int itemCount) {
        UUID attemptId = UUID.randomUUID();
        boolean accepted = checkoutService.accepts(attemptId, itemCount);
        HttpStatus status = accepted ? HttpStatus.OK : HttpStatus.BAD_REQUEST;
        return ResponseEntity.status(status).body(new CheckoutCheck(attemptId, accepted));
    }

    public record CheckoutCheck(UUID attemptId, boolean accepted) {
    }
}
```

Write the levels in `src/main/resources/application.yml`. The *root logger* is the top of the logger hierarchy and provides the fallback level when no more specific level is set. The name `com.example.checkout` covers that package and its descendants unless a more specific logger has its own setting.

```yaml
logging:
  level:
    root: INFO
    "com.example.checkout": DEBUG
```

Start the application and, in another terminal, send two requests:

```bash
mvn spring-boot:run
```

```bash
curl -i -X POST 'http://localhost:8080/checkout/check?items=0'
curl -i -X POST 'http://localhost:8080/checkout/check?items=2'
```

With the default port and no other overrides, expect `400` for the empty cart and `200` for the positive count. In the application console, look for `checkout_evaluated` followed by the corresponding `checkout_rejected` or `checkout_accepted` for each attempt. The ID in the response matches the ID in both messages for that request. Under concurrent traffic, lines for different attempts can interleave. Match by ID rather than by position.

Now remove the `com.example.checkout` setting and restart. The requests have the same results and the `INFO` outcomes remain, but `checkout_evaluated` disappears. The code still calls `logger.debug(...)`; the effective threshold changes what Logback does with that call.

**Key points**
- Application code uses SLF4J; the default Spring Boot backend is Logback.
- Set an explicit root level and narrow overrides in `application.yml`.
- Verify logging changes against the same request; the application outcome should not change.

## Under the Hood

There are two different moments to follow. During **startup**, Boot turns configuration properties into logging settings. During **request handling**, Logback uses those settings to decide what to do with each call. It does not read `application.yml` every time your service reports an event.

```mermaid
sequenceDiagram
    participant B as Boot
    participant S as System
    participant C as Checkout
    participant L as Logger
    participant A as Console
    B->>S: Initialize logging
    B->>S: Set configured levels
    Note over C,A: During a request
    C->>L: Call debug
    L->>L: Check effective level
    alt DEBUG accepted
        L->>A: Append event
        A->>A: Encode and write
    else DEBUG rejected
        L-->>C: Return without event
    end
```

1. **Boot** asks **System**, its logging-system abstraction, to initialize the backend. With the default backend, initialization sets up Logback and its console destination.
2. **Boot** asks **System** to set the levels from the application configuration. The root and the checkout package now have their configured levels.
3. **During a request**, **Checkout** calls `debug` on **Logger**, the Logback logger obtained through SLF4J.
4. **Logger** checks the effective level, the threshold it has after accounting for inheritance.
5. If **DEBUG accepted**, **Logger** creates an event and passes it to **Console**. **Console** encodes it as output and writes it to the console stream.
6. If **DEBUG rejected**, **Logger** returns to **Checkout** without creating a Logback event for that call. The application continues with the next line of service code in either case.

### Startup: From YAML to a Logger Hierarchy

Logging must work before Spring finishes building the application. If a configuration error prevents the application context from starting, the developer still needs to see that error. Boot therefore prepares logging through application startup events rather than waiting to create a normal application bean for it.

`LoggingApplicationListener` handles that early work. On `ApplicationStartingEvent`, it obtains the `LoggingSystem` for the application and calls `beforeInitialize()`. In this setup the implementation is `LogbackLoggingSystem`. Later, on `ApplicationEnvironmentPreparedEvent`, the Spring `Environment` exposes the loaded configuration, including the `logging.level` entries from `application.yml`. The listener initializes the logging system for that environment and applies the configured levels through `LoggingSystem.setLogLevel(...)`. This happens before ordinary application components are created. A bean that tries to set basic startup logging cannot govern messages Boot has already emitted.

Inside Logback, `LoggerContext` holds named loggers. Logback relates names with dots into a hierarchy: the logger for `com.example.checkout.CheckoutService` is below `com.example.checkout`, and every logger is ultimately below the root. A logger can have an explicitly assigned level or inherit from the closest ancestor that does. Logback maintains the resulting effective level on the logger and updates inheriting descendants when a level changes. It does not have to split the logger name and search the package tree for every call.

When the JVM initializes `CheckoutService`, `LoggerFactory.getLogger(CheckoutService.class)` asks for a logger with the class’s fully qualified name. SLF4J resolves a *provider*, the implementation that connects its API to a backend. With Boot’s default setup, Logback supplies that provider and returns a `ch.qos.logback.classic.Logger`. The static field holds that logger reference for future calls; each HTTP request does not create a new logger. The package logger can already have its configured level even though nothing calls `getLogger()` directly with the package name.

### Request Time: From a Method Call to Console Bytes

On the request thread, Java evaluates the arguments to `logger.debug(...)` before calling the method. In this example that means passing an existing `UUID` and an item count. Logback evaluates the call against the logger’s effective level. For the default configuration with no custom pre-event filters, a disabled call returns without creating a `LoggingEvent` or formatting the message. It cannot undo work Java already did to evaluate the arguments.

For an accepted call, Logback creates a `ch.qos.logback.classic.spi.LoggingEvent` carrying information such as the logger name, level, message template, and arguments. An *appender* is the component to which Logback delivers accepted events for output. Logback’s `Logger` uses `callAppenders(...)` to send the event to appenders attached to that logger and, by default, to ancestors. This propagation is called *additivity*. In the default arrangement the checkout logger inherits the route to the console appender attached to the root.

The root’s level is not a second check on a child logger’s event. With `root: INFO` and `com.example.checkout: DEBUG`, the checkout logger accepts its `DEBUG` event and passes it to the root’s appender. An appender can have its own filter, but that is a separate rule. This is why the example shows checkout `DEBUG` output without setting the whole application to `DEBUG`.

The console appender, `ch.qos.logback.core.ConsoleAppender`, uses an *encoder*, which turns the event into bytes. With Boot’s default text console setup, the output includes metadata such as the timestamp, level, thread, and logger name, along with the formatted message. The appender writes to the console stream. With the default synchronous console appender, the request thread performs the logging work rather than handing it to a dedicated logging worker. A collector may read the stream separately, but that does not put an asynchronous boundary between your code and Logback’s console write.

### See It Yourself

With the `DEBUG` override in place, attach a debugger and set a breakpoint in `ch.qos.logback.classic.Logger.callAppenders`. Send the zero-item request. When the event’s logger name is `com.example.checkout.CheckoutService`, inspect its level and message template. You should reach the breakpoint for both the evaluation and the outcome. Inspect the thread in the debugger: the call is on the thread serving the request.

Remove the override and restart under the debugger. A breakpoint on the `logger.debug(...)` line in `CheckoutService` still fires. The `DEBUG` call now returns without reaching `callAppenders`; the `INFO` call still reaches it. That pair of breakpoints separates the line Java executes from the event Logback actually sends.

**Key points**
- Boot initializes logging and applies levels during startup; a request does not reload YAML.
- Logback caches each logger’s effective level and checks it before creating an event.
- Accepted events can reach ancestor appenders without another logger-level check.
- The default console write runs on the calling thread.

## Keep Logging Useful Under Load

The cheapest expensive diagnostic is the one you never build. Placeholders avoid constructing a formatted message for an ordinary disabled call, but they do not make Java method arguments lazy. If you pass the result of sorting and joining item codes, the sort still runs even when the event is rejected.

```mermaid
flowchart TD
    R["Request thread"] --> E["Is DEBUG enabled?"]
    E -->|no| S["Skip diagnostic work"]
    E -->|yes| B["Build safe summary"]
    B --> D["Call debug with summary"]
    D --> T["Still enabled at the logging call?"]
    T -->|no| C["Continue request"]
    T -->|yes| L["Create log event"]
    L --> W["Write to console in the default setup"]
    S --> C
    W --> C
```

1. The **Request thread** asks **Is DEBUG enabled** before constructing a diagnostic summary.
2. On the **no** branch, it reaches **Skip diagnostic work** and proceeds to **Continue request** without sorting, joining, or calling the logger for this diagnostic.
3. On the **yes** branch, it reaches **Build safe summary**. The summary contains safe counts or categories rather than customer data.
4. The logging call can then **Create log event** and **Write to console**. With the default synchronous output, the request reaches **Continue request** after the write returns.

The following versions contrast an eager diagnostic with a guarded one. Their input map contains category labels from a fixed application vocabulary, not item descriptions or customer-entered text. Build a summary like this only if the categories explain a real decision and the vocabulary bounds the output.

```java
package com.example.checkout;

import java.util.Map;
import java.util.StringJoiner;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public class EagerCheckoutDiagnostics {

    private static final Logger logger =
            LoggerFactory.getLogger(EagerCheckoutDiagnostics.class);

    public void recordCategories(Map<String, Integer> categoryCounts) {
        logger.debug("checkout_categories counts={}",
                summarize(categoryCounts)); // Runs even with DEBUG off.
    }

    private String summarize(Map<String, Integer> categoryCounts) {
        StringJoiner summary = new StringJoiner(",");
        categoryCounts.entrySet().stream()
                .sorted(Map.Entry.comparingByKey())
                .forEach(entry -> summary.add(entry.getKey() + "=" + entry.getValue()));
        return summary.toString();
    }
}
```

```java
package com.example.checkout;

import java.util.Map;
import java.util.StringJoiner;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public class GuardedCheckoutDiagnostics {

    private static final Logger logger =
            LoggerFactory.getLogger(GuardedCheckoutDiagnostics.class);

    public void recordCategories(Map<String, Integer> categoryCounts) {
        if (!logger.isDebugEnabled()) { // Skip the sort and join.
            return;
        }

        StringJoiner summary = new StringJoiner(",");
        categoryCounts.entrySet().stream()
                .sorted(Map.Entry.comparingByKey())
                .forEach(entry -> summary.add(entry.getKey() + "=" + entry.getValue()));
        logger.debug("checkout_categories counts={}", summary.toString());
    }
}
```

Don’t guard every call. In `CheckoutService`, its attempt ID and item count are already available, and the placeholder form is enough. Guard work that exists only to produce the message. Better yet, leave out the summary if a single count answers the question.

Under load, log volume multiplies by the number of requests. Formatting consumes CPU and allocates memory. Concurrent writes can contend for a shared output destination. If that destination slows or its buffers fill, a synchronous write can increase request latency. A collector can also fall behind, making logs arrive late or drop depending on its configuration. When diagnosing a live issue, scope `DEBUG` to the smallest useful package or class, set a time to restore it, and check request latency and output volume while it is enabled.

An *asynchronous appender* passes events to a worker through a queue instead of writing each one on the request thread. It can reduce the time spent writing on that thread while the worker keeps up. A queue cannot increase the throughput of the destination. When it fills, the configuration must decide what to drop or which caller must wait. Unwritten events can also be lost if the process exits before the queue drains. Do not introduce a queue until you know what loss or blocking the service can tolerate.

Keep credentials, authorization headers, payment details, and whole request bodies out of both normal and diagnostic logs. If you need to explain a rejection, log an allowlisted reason code instead of the submitted value. If a failure warrants an exception, pass the exception itself to SLF4J at the boundary that owns the failure, rather than logging only its message or printing the same stack trace on every layer it crosses. Review what its message contains; passing the exception object is not a way to sanitize it.

On a platform that already collects console output, start with the console and let the platform handle retention. If a deployment instead requires a local file, Boot accepts `logging.file.name`. This adds file output; it does not turn off console output. Use it only when you know who owns the path, permissions, rotation, and disk budget.

```yaml
logging:
  level:
    root: INFO
  file:
    name: "logs/checkout.log"
```

**Key points**
- Placeholders defer formatting, not Java argument evaluation.
- Narrow diagnostic logging by logger name and by time.
- Asynchronous output trades immediate writes for queue capacity and a loss or blocking policy.
- Choose safe fields before calling the logger; destination settings cannot make unsafe fields safe.

## What Logging Configuration Is NOT

```mermaid
flowchart LR
    Q["Operational question"] --> D["Explain one checkout"]
    Q --> R["Measure checkout rate"]
    Q --> A["Prove a policy change"]
    D --> L["Application log"]
    R --> M["Metric"]
    A --> U["Audit record"]
```

1. Start at **Operational question** and ask what answer you need rather than turning on more output by default.
2. To **Explain one checkout**, use an **Application log** entry with an attempt ID and a decision reason.
3. To **Measure checkout rate**, use a **Metric**, a numeric measurement that can be aggregated over time.
4. To **Prove a policy change**, use an **Audit record**, a record whose access, retention, and integrity are designed for later review.

### Not a Print Statement With a Timestamp

`System.out.println(...)` writes text directly to standard output. It does not consult `logging.level` or attach a logger name and a level. You may see both a print statement and a Logback line in the same terminal, but that does not make their controls interchangeable.

```java
package com.example.checkout;

import java.util.UUID;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public class CheckoutRejectionReporter {

    private static final Logger logger =
            LoggerFactory.getLogger(CheckoutRejectionReporter.class);

    public void printRejection(UUID attemptId) {
        System.out.println("checkout_rejected attemptId=" + attemptId); // Ignores levels.
    }

    public void logRejection(UUID attemptId) {
        logger.info("checkout_rejected attemptId={} reason=EMPTY_CART", attemptId);
    }
}
```

Use the second form for application events. It gives the operator a threshold to control and the support team a reason to read. A print statement can still be the right interface when writing the deliberate output of a command-line tool; that output belongs to the command’s caller, not to an application log.

### Not a Request Counter or a Trace

A metric answers questions such as “How many checkouts per minute are failing?” A trace follows one operation across components, often across process boundaries. An attempt ID in a message lets you correlate this example’s lines, but it does not automatically propagate that ID through remote calls or measure how long each stage took. Nor should a count of matching log lines be treated as the true request count when thresholds, collection failures, or deliberate omissions can hide events.

### Not an Audit Trail

An `INFO` line about an administrative change may help diagnose a ticket. It does not prove that every change was recorded, that the record cannot be altered, or that it will be retained long enough for review. An audit trail needs requirements for identity, durability, access, and integrity. Turning up the log level does not supply any of those properties.

**Key points**
- Use SLF4J for configurable application events and standard output directly for intentional command output.
- Logs explain individual events; metrics and traces answer different questions.
- A required audit record must not depend on whether someone enables a logger.

## Putting It All Together

Suppose the checkout code is deployed with only the root level set to `INFO`. An operator has a report of unexpected empty-cart rejections and wants to reproduce one on a development instance. The change should give them the item count for that decision without turning every Spring component into a source of `DEBUG` messages.

```mermaid
flowchart LR
    B["Root at INFO"] --> O["Find checkout outcome"]
    O --> Q["Need decision detail"]
    Q -->|no| K["Keep baseline"]
    Q -->|yes| D["Enable checkout DEBUG"]
    D --> R["Repeat request"]
    R --> M["Match attempt ID"]
    M --> S["Restore baseline"]
```

1. Start with **Root at INFO** and **Find checkout outcome** by searching for the stable event name and, if available, the attempt ID.
2. At **Need decision detail**, decide whether the outcome already answers the question. If it does, **Keep baseline** and change nothing.
3. If the outcome is insufficient, **Enable checkout DEBUG** on one instance and **Repeat request** with a known input.
4. **Match attempt ID** in the response, the `DEBUG` evaluation, and the `INFO` outcome. Once you have the evidence, **Restore baseline** so subsequent requests do not continue to produce diagnostics.

For the sample, remove the package override from `application.yml` to establish the baseline. In a shell running a development instance, set the package level for that process only:

```bash
LOGGING_LEVEL_COM_EXAMPLE_CHECKOUT=DEBUG mvn spring-boot:run
```

Spring Boot maps that environment variable to the package-level setting. The override applies to the process started by this command; it is not a command that changes an application already running. For a specific mixed-case class name such as `com.example.checkout.CheckoutService`, prefer the exact logger name in a YAML key or a `--logging.level.com.example.checkout.CheckoutService=DEBUG` application argument. The environment-variable mapping lowercases the logger name, which is fine for the example package but would not preserve the class name.

Repeat the zero-item request. The response still reports rejection. The diagnostic now records `itemCount=0`, and the outcome records `reason=EMPTY_CART`. Those two facts answer the immediate question: the service received zero as the count and followed the expected branch. They do not tell you why a client sent zero. Keep the next investigation at the input boundary instead of raising the root level and hoping a library log explains it.

Stop that development instance and start it normally to restore the baseline. Submit the same request once more and confirm that the `INFO` outcome remains visible while `checkout_evaluated` no longer appears. That last verification matters: a temporary diagnostic is not finished until you have confirmed that it is temporary.

**Key points**
- Start with an `INFO` baseline and an outcome that answers the support question.
- Raise only the logger you need and reproduce with a known input.
- Verify both the diagnostic while it is enabled and its removal after the investigation.
