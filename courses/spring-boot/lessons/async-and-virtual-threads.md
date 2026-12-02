# @Async and Virtual Threads

A checkout page asks your Spring Boot application for a quote on product `42`. The application calls pricing, waits for the price, then calls inventory and waits for the stock count. Neither service needs the other’s answer, but the customer waits for both calls in sequence.

You change the endpoint to submit both calls before waiting for either result. An executor is the component that accepts those tasks and arranges for them to run. The endpoint still sends one HTTP response containing both answers; only the way the application gets those answers changes.

Now a slow inventory service holds many calls open at once. A platform thread is a Java thread backed by an operating-system thread. If each outbound call occupies one platform thread while it waits, you can run out of workers even when the CPU has room to do more work.

You switch the outbound tasks to virtual threads, which the Java Virtual Machine schedules onto platform threads as needed. A virtual thread waiting on supported socket operations can release its platform thread for other work. You still cap the number of outbound tasks because inventory has not gained any capacity.

**`@Async` is a Spring annotation that hands a method call to an executor, while a virtual thread is a JVM-managed thread that lets blocking work wait without necessarily occupying an operating-system thread.**

## Make Two Separate Decisions

First ask whether the caller should hand work off at all. Our quote needs two independent results, so starting both calls lets their waits overlap. If stock depended on the price response, submitting both tasks would not remove that dependency. If an endpoint needs only one blocking call and can already run it on a virtual request thread, a direct call is often simpler than an extra handoff.

Then choose how the handed-off tasks run. `@Async` works with platform threads or virtual threads. Virtual threads also work without Spring: Java can start one directly or create an executor that starts one per task. Neither choice changes which results the caller needs.

```mermaid
flowchart LR
    sequential["Sequential handler"] --> price["Price call"]
    price --> stock["Stock call"]
    stock --> single["Sequential quote"]
    concurrent["Concurrent handler"] --> priceTask["Price task"]
    concurrent --> stockTask["Stock task"]
    priceTask --> combine["Combine results"]
    stockTask --> combine
    combine --> quote["Combined quote"]
```
1. **Sequential handler** starts **Price call** and waits for the price.
2. **Price call** returns before **Stock call** starts, even though stock does not need the price.
3. **Stock call** returns, and the handler can build the **Sequential quote**.
4. **Concurrent handler** submits **Price task** and **Stock task** without waiting between submissions. Either task can reach its service first.
5. **Price task** and **Stock task** each supply one input to **Combine results**. A successful quote needs both.
6. **Combine results** builds the **Combined quote**, which has the same fields as the **Sequential quote**.

Overlapping waits helps when remote latency dominates. It does not make either service faster. It also changes the traffic pattern: a burst of requests can reach both services at once rather than reaching inventory only as pricing calls finish.

A virtual thread makes sense here because each task spends much of its time waiting for a response. If the quote instead spent most of its time calculating discounts, more threads would not produce more CPU cores. For CPU-heavy work, limit parallel work according to the CPU available to the process and measure before adding a handoff.

**Key points**
- Use a handoff when the caller and task can make independent progress.
- Use virtual threads to make supported blocking waits cheaper, not to make computation faster.
- Overlapping calls changes downstream traffic even when the HTTP contract stays the same.

## Build the Quote Endpoint

Start with a Java 25 Spring Boot 4.2.0 application. Use `spring-boot-starter-webmvc` for the server and `spring-boot-starter-restclient` for the blocking HTTP client. Put the application classes in `src/main/java/com/example/quote/` and `application.yml` in `src/main/resources/`. The final section provides a local server that stands in for both dependencies.

Spring calls the objects it creates and manages *beans*. A *proxy* is an object Spring puts in front of a bean so it can intercept calls before they reach the bean’s implementation. The controller receives the worker proxy through its constructor. `@EnableAsync` turns on interception for `@Async`, and `proxyTargetClass = true` selects class-based proxies for this example.

```java
package com.example.quote;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableAsync;

@SpringBootApplication
@EnableAsync(proxyTargetClass = true)
public class QuoteApplication {

    public static void main(String[] args) {
        SpringApplication.run(QuoteApplication.class, args);
    }
}
```

Give outbound quote work its own named executor. `SimpleAsyncTaskExecutor` starts a thread for each admitted task rather than taking a thread from a pool of reusable workers. A concurrency limit caps how many tasks may run at once. Here, when all slots are occupied, submission fails immediately instead of making the submitting thread wait for a slot.

```java
package com.example.quote;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.task.SimpleAsyncTaskExecutor;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class QuoteConfiguration {

    @Bean(name = "quoteExecutor", destroyMethod = "close")
    SimpleAsyncTaskExecutor quoteExecutor() {
        var executor = new SimpleAsyncTaskExecutor("quote-");
        executor.setVirtualThreads(true);
        executor.setConcurrencyLimit(32);
        executor.setRejectTasksWhenLimitReached(true); // Reject instead of waiting.
        executor.setTaskTerminationTimeout(5_000);
        return executor;
    }

    @Bean
    RestClient quoteRestClient(RestClient.Builder builder) {
        var requests = new SimpleClientHttpRequestFactory();
        requests.setConnectTimeout(200);
        requests.setReadTimeout(400);
        return builder.requestFactory(requests).build();
    }
}
```

The HTTP timeouts here are in milliseconds: `200` for connecting and `400` for a read wait. Neither is a deadline for the entire quote. Separately, the MVC timeout limits how long the servlet request waits for an asynchronous result. The executor’s five-second termination timeout is for closing the executor, not for processing a request.

```yaml
spring:
  mvc:
    async:
      request-timeout: 2s

quote:
  pricing-base-url: http://127.0.0.1:8081
  inventory-base-url: http://127.0.0.1:8081
```

A `CompletableFuture` represents a result that can arrive later, either as a value or as a failure. It also lets you register actions that depend on that result. Inside each worker method, the HTTP call is still blocking. The method returns an already completed future only after it has the response; the proxy gives the caller a different future representing the submitted task.

```java
package com.example.quote;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

import java.util.concurrent.CompletableFuture;

@Service
public class QuoteWorkers {

    private static final Logger log = LoggerFactory.getLogger(QuoteWorkers.class);

    private final RestClient http;
    private final String pricingBaseUrl;
    private final String inventoryBaseUrl;

    public QuoteWorkers(
            RestClient http,
            @Value("${quote.pricing-base-url}") String pricingBaseUrl,
            @Value("${quote.inventory-base-url}") String inventoryBaseUrl) {
        this.http = http;
        this.pricingBaseUrl = pricingBaseUrl;
        this.inventoryBaseUrl = inventoryBaseUrl;
    }

    @Async("quoteExecutor")
    public CompletableFuture<Price> fetchPrice(long productId) {
        logFetch("pricing", productId);
        Price price = http.get()
                .uri(pricingBaseUrl + "/prices/{id}", productId)
                .retrieve()
                .body(Price.class);
        if (price == null) {
            throw new RestClientException("Pricing returned no body");
        }
        return CompletableFuture.completedFuture(price);
    }

    @Async("quoteExecutor")
    public CompletableFuture<Stock> fetchStock(long productId) {
        logFetch("inventory", productId);
        Stock stock = http.get()
                .uri(inventoryBaseUrl + "/stock/{id}", productId)
                .retrieve()
                .body(Stock.class);
        if (stock == null) {
            throw new RestClientException("Inventory returned no body");
        }
        return CompletableFuture.completedFuture(stock);
    }

    private void logFetch(String dependency, long productId) {
        Thread thread = Thread.currentThread();
        log.debug("{} product={} thread={} virtual={}",
                dependency, productId, thread.getName(), thread.isVirtual());
    }

    public record Price(long priceCents) {}

    public record Stock(int availableUnits) {}
}
```

The controller submits both calls, then uses `thenCombine` to describe what to do when both succeed. It returns that combined future to Spring MVC instead of calling `join()`, which would wait for the result on the current thread. The example maps executor rejection to `503 Service Unavailable`. It maps a `RestClientException` reported by the combined future before the MVC timeout to `502 Bad Gateway`. MVC also returns `503` by default on an async timeout, so the status alone does not identify an executor rejection.

```java
package com.example.quote;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClientException;
import org.springframework.web.server.ResponseStatusException;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.RejectedExecutionException;

@RestController
public class QuoteController {

    private final QuoteWorkers workers;

    public QuoteController(QuoteWorkers workers) {
        this.workers = workers;
    }

    @GetMapping("/quotes/{productId}")
    public CompletableFuture<Quote> quote(@PathVariable("productId") long productId) {
        try {
            var price = workers.fetchPrice(productId);
            var stock = workers.fetchStock(productId); // Submit before waiting.
            return price.thenCombine(stock, (priceResult, stockResult) ->
                    new Quote(productId, priceResult.priceCents(), stockResult.availableUnits()));
        } catch (RejectedExecutionException rejected) {
            throw new ResponseStatusException(
                    HttpStatus.SERVICE_UNAVAILABLE, "Quote workers are busy", rejected);
        }
    }

    @ExceptionHandler(RestClientException.class)
    public ResponseEntity<Void> dependencyFailure() {
        return ResponseEntity.status(HttpStatus.BAD_GATEWAY).build();
    }

    public record Quote(long productId, long priceCents, int availableUnits) {}
}
```

```mermaid
flowchart TD
    controller["QuoteController"] --> proxy["QuoteWorkers proxy"]
    proxy --> executor["quoteExecutor"]
    executor --> pricing["Pricing task"]
    executor --> inventory["Inventory task"]
    pricing --> future["Combined future"]
    inventory --> future
    future --> mvc["Spring MVC"]
```
1. **QuoteController** calls **QuoteWorkers proxy** twice, once per dependency.
2. **QuoteWorkers proxy** submits each call to **quoteExecutor** and gives the controller a future for each admitted call.
3. **quoteExecutor** starts a virtual thread for **Pricing task** and another for **Inventory task** if both submissions are admitted.
4. **Pricing task** and **Inventory task** each complete their own future. **Combined future** produces a quote only if both succeed.
5. The controller returns **Combined future** to **Spring MVC**, which uses its eventual outcome to finish the HTTP response.

**Key points**
- Name the executor on `@Async` to make the capacity boundary explicit.
- A blocking `RestClient` call can run on a virtual thread without changing its programming model.
- Submit both calls before combining their results; return the combined future to MVC.

## Under the Hood

### Startup: Spring Builds the Proxy, Not the Quote Threads

`@EnableAsync` uses proxy-based interception by default. `AsyncConfigurationSelector` selects `ProxyAsyncConfiguration`, which registers an `AsyncAnnotationBeanPostProcessor`. A bean post-processor can inspect or wrap beans as Spring creates them. This one uses an `AsyncAnnotationAdvisor` to identify calls that need asynchronous interception and attach the interceptor that handles them.

When Spring initializes `QuoteWorkers`, the post-processor makes its eligible methods accessible through a proxy. In this application, the proxy is a generated subclass, so `QuoteController` can still declare a constructor parameter of type `QuoteWorkers`. A final method cannot be overridden and is not advised by a class-based proxy. A final class that needs such a proxy cannot be subclassed, so bean creation fails.

Spring also creates the `quoteExecutor` bean and stores its thread configuration and concurrency limit. It does not prestart 32 threads. That number describes the maximum concurrent tasks, not a set of idle workers.

### Runtime: From Method Call to Future

```mermaid
sequenceDiagram
    participant MVC as MVC
    participant Proxy as Proxy
    participant Exec as Executor
    participant Work as Worker
    participant Remote as Pricing
    MVC->>Proxy: fetchPrice
    Proxy->>Exec: submitCompletable
    Exec->>Work: Start virtual thread
    par Caller continues
        Exec-->>Proxy: Submission future
        Proxy-->>MVC: Return future
    and Worker runs
        Work->>Remote: GET /prices/42
        Remote-->>Work: Price response
        Work->>Work: Complete submission future
    end
```
1. **MVC**, through `QuoteController` on the request thread, calls `fetchPrice` on **Proxy**.
2. **Proxy** selects **Executor** using the `quoteExecutor` name and submits a callable using `submitCompletable`.
3. **Executor** checks admission and, on the success path shown, starts a virtual thread for **Worker**. If admission fails, submission throws on the request thread instead.
4. In the **Caller continues** branch, **Executor** returns the submission future to **Proxy**, which returns it to the controller in **MVC**. The controller can now submit the stock call.
5. In the **Worker runs** branch, **Worker** invokes the target method, which sends `GET /prices/42` to **Pricing**. This branch can progress before or after the caller gets its future.
6. **Pricing** sends back the response. **Worker** decodes it, and the submitted computation completes the submission future. No extra thread is needed just to publish the value.

The interceptor installed for `@Async` is `AnnotationAsyncExecutionInterceptor`, a subclass of `AsyncExecutionInterceptor`. On a call, it resolves the concrete method and reads its executor qualifier, the bean name in `@Async("quoteExecutor")`. `AsyncExecutionAspectSupport` caches the resolved executor by method in a concurrent map, so repeated calls do not need another bean lookup for the same method.

`AsyncExecutionInterceptor` wraps the intercepted invocation in a callable. The target method has not run yet. Because its declared return type is `CompletableFuture`, Spring submits the callable through `AsyncTaskExecutor.submitCompletable`. The executor’s admission check runs on the submitting thread. That is why the controller can catch rejection around `fetchPrice` or `fetchStock`: the proxy throws on the submitting thread instead of returning a future for that call.

On the worker thread, the callable proceeds with the target invocation. If the target returns a `Future`, the callable obtains the value from it. In our example, that inner future is already complete, so obtaining the value does not introduce another wait. If the target throws, the future returned to the controller completes exceptionally. Returning an unfinished future from inside the target can make the worker wait for that inner future; it is not a way to get a second handoff for free.

### Runtime: What Waits, and Where

The JDK schedules a virtual thread onto a *carrier*, a platform thread that runs it while it can make progress. During supported blocking socket waits, the virtual thread can unmount from its carrier. When the operation can resume, the virtual thread becomes runnable and may continue on a different carrier. Its Java stack and thread-local state belong to the virtual thread, not to whichever carrier currently runs it.

Not every wait releases a carrier. On Java 25, entering a `synchronized` block is no longer by itself the usual reason a virtual thread stays attached during a blocking wait. Native or foreign calls can still hold a carrier. CPU work also needs a carrier for as long as it runs. In either case, the executor’s concurrency slot remains occupied until the task wrapper exits, even if the virtual thread released its carrier while waiting.

Spring MVC has a separate handoff for the response. `DeferredResultMethodReturnValueHandler` adapts the returned `CompletionStage`—the interface through which a future exposes its eventual result—to a `DeferredResult`. `WebAsyncManager` starts Servlet asynchronous processing, which keeps the HTTP request open while letting the dispatch that called the controller return. When the result arrives, MVC dispatches the request again to render the quote or resolve the exception.

The `thenCombine` function is not a new executor task. It can run on a thread completing a future, or inline when the results are already available. Keep it short: constructing a record is appropriate; making a third blocking HTTP call inside that function hides where the new wait happens.

### See It Yourself

Add this top-level block to `application.yml` and call the endpoint from the final section:

```yaml
logging:
  level:
    com.example.quote.QuoteWorkers: DEBUG
```

The two worker log entries should report `virtual=true` and names beginning with `quote-`. Their order is not guaranteed. Set breakpoints in `AsyncExecutionInterceptor.invoke` and `QuoteWorkers.fetchPrice` and inspect `Thread.currentThread()` at each. The first breakpoint is on the submitting thread; the second is on the virtual thread. To see the separate HTTP response handoff, set another breakpoint in `DeferredResultMethodReturnValueHandler.handleReturnValue`.

**Key points**
- The proxy and executor configuration exist at startup; task futures and virtual threads are created on submission.
- Rejection happens on the submitting thread; target execution failures arrive through the future.
- The worker handoff and MVC’s asynchronous HTTP response are separate mechanisms.

## Put a Limit on Waiting

A quiet development system can make an uncapped executor look adequate. The problem appears when a dependency slows down. New requests keep arriving while earlier calls stay open longer. Without admission control, work can pile up as virtual threads, open connections, unfinished futures, and request data held in memory. The application may fail from those costs long before it runs out of operating-system threads.

This factory illustrates what to avoid for a request path with no other admission limit. It is not part of the runnable configuration.

```java
package com.example.quote;

import org.springframework.core.task.SimpleAsyncTaskExecutor;

public class UncappedQuoteExecutorFactory {

    public SimpleAsyncTaskExecutor create() {
        var executor = new SimpleAsyncTaskExecutor("uncapped-quote-");
        executor.setVirtualThreads(true); // Thread choice is not a task limit.
        return executor;
    }
}
```

Use the limit and rejection settings from `QuoteConfiguration` together. A concurrency limit without immediate rejection can move the wait onto the submitting thread. In the controller that means waiting before MVC even starts its asynchronous response handling. Immediate rejection makes that overload visible as a `503` instead.

```mermaid
flowchart TD
    submit["Submit outbound task"] --> check["Slot available?"]
    check -->|Yes| run["Run remote call"]
    run --> finish["Task exits and frees slot"]
    check -->|No| reject["Reject submission"]
    reject --> unavailable["Return 503"]
```
1. **Submit outbound task** enters the executor once per dependency call, not once per quote.
2. **Slot available?** checks whether the executor can admit another running task.
3. On **Yes**, **Run remote call** occupies one slot for the admitted task, including time spent waiting on the network.
4. **Task exits and frees slot** makes capacity available after the admitted task finishes, including on failure.
5. On **No**, **Reject submission** throws on the caller’s thread without waiting for a slot.
6. **Return 503** is the controller’s response to rejection. It does not undo a first task that was already accepted before the second submission failed.

The limit of `32` is an example, not a recommendation. It is shared by pricing and inventory in a single application process. Suppose you expect 100 quotes per second, each quote makes two calls, and each outbound task occupies its slot for an average of 200 milliseconds. That offered load needs about 40 concurrent slots on average before accounting for bursts. With only 32, you should expect rejection under that scenario. Raising the limit may simply move the bottleneck into inventory. If slow inventory calls routinely take most of the slots, consider separate executors with separate limits. When you add application replicas, remember that each replica has its own limit.

Treat timeout handling as a separate design decision. A socket read timeout limits a read wait, not the time for the entire response. An MVC timeout can end the HTTP exchange while worker calls are still running. Likewise, a future reporting failure does not prove that a sibling task stopped. For this read-only quote, finishing a partially admitted call costs capacity but need not undo any business change. Do not assume the same for tasks that write data or call a service with side effects.

Measure admitted and rejected tasks, active outbound calls, and each dependency’s latency and failures. Rehearse with one slow dependency while the other stays healthy. If executor rejections increase during the slowdown while memory and outbound concurrency stay under control, the limit is doing its job. Track MVC timeouts separately. If most clients time out before you reject work, find where they are waiting: submission, connection acquisition, response reads, or a retry loop.

Spring Boot can also configure virtual threads for supported integrations, including embedded Tomcat request handling. This is an application-wide setting you can add separately; the named quote executor already uses virtual threads without it.

```yaml
spring:
  threads:
    virtual:
      enabled: true
  mvc:
    async:
      request-timeout: 2s
```

Enabling that setting does not replace your named executor or impose an outbound limit. It is useful when you also want to run ordinary blocking request handlers on virtual threads. If all you need is a single outbound result on such a handler, start by calling the service directly.

**Key points**
- Set limits according to downstream capacity, not the number of virtual threads you can create.
- A timeout bounds a particular wait; it does not prove the underlying work stopped.
- A shared limit can let one slow dependency crowd out another.

## What This Concurrency Model Is NOT

### A Rewrite of Calls Inside the Same Bean

A method calling `this.onWorker()` does not enter the proxy a second time. The same code can look asynchronous when called from another bean and run inline when called through `this`.

```java
package com.example.quote;

import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Service;

import java.util.concurrent.CompletableFuture;

@Service
public class SameBeanLookup {

    public CompletableFuture<Boolean> check() {
        return this.onWorker(); // Calls the target directly.
    }

    @Async("quoteExecutor")
    public CompletableFuture<Boolean> onWorker() {
        return CompletableFuture.completedFuture(Thread.currentThread().isVirtual());
    }
}
```

Keep the orchestration and the worker entry point in separate beans, as `QuoteController` and `QuoteWorkers` already do. The following caller reaches the annotated method through the injected reference.

```java
package com.example.quote;

import org.springframework.stereotype.Service;

import java.util.concurrent.CompletableFuture;

@Service
public class ProxyBackedLookup {

    private final SameBeanLookup lookup;

    public ProxyBackedLookup(SameBeanLookup lookup) {
        this.lookup = lookup;
    }

    public CompletableFuture<Boolean> check() {
        return lookup.onWorker(); // Enters the injected proxy.
    }
}
```

```mermaid
flowchart TD
    direct["SameBeanLookup.check"] --> internal["Target onWorker"]
    external["ProxyBackedLookup.check"] --> proxy["Injected lookup proxy"]
    proxy --> executor["quoteExecutor"]
    executor --> worker["Worker onWorker"]
```
1. **SameBeanLookup.check** calls **Target onWorker** directly, so the method runs on the caller’s thread and no executor gets involved.
2. **ProxyBackedLookup.check** calls **Injected lookup proxy** because its dependency is a Spring-managed reference.
3. **Injected lookup proxy** identifies `onWorker` as an async method and submits it to **quoteExecutor**.
4. **quoteExecutor** runs **Worker onWorker** on a virtual thread if it admits the task. The method body is the same; the route taken to reach it is different.

If the request thread is already virtual, both examples can report `true`. To verify the handoff, compare the thread name or identity on both sides as well as `isVirtual()`.

### A Copy of the Caller’s Transaction or Request State

A *thread-local* is state associated with one Java thread. Spring’s imperative transactions bind resources such as a database connection to the current thread. Moving a method call to an executor does not move the caller’s transaction. A worker reading a row that the caller has not committed might not see it at all.

If the worker needs a transaction, give it its own transaction boundary on the worker thread. If it needs data from a caller’s write, arrange the handoff after that write commits. For request data, pass values such as `productId` explicitly. If you also need a diagnostic correlation ID, propagate that context deliberately rather than assuming the worker inherits all request state. A virtual thread has its own thread-locals; it does not share the submitting thread’s state just because both are Java threads.

### A Durable Job Queue

A durable queue records work somewhere it can survive the application process. `@Async` does not do that. An accepted task is still in-process work. The executor’s bounded shutdown wait gives some work a chance to finish on an orderly stop; it cannot recover work after a process crash.

A quote is safe to recompute on a later request. Charging an order is different. Returning success just because an executor accepted the charge task would leave you unable to tell, after a crash, whether the charge ran. Use a durable job mechanism when accepting work creates an obligation to finish it or to report a recoverable failure. Also avoid `void` for work the caller needs to observe: there is no future to carry an exception back to the caller.

**Key points**
- A call through `this` bypasses the async proxy.
- A worker starts with its own thread-bound state, not the caller’s transaction.
- Executor acceptance is not a promise that work survives process failure.

## Putting It All Together

For a local run, save the following fixture as `demo/QuoteUpstreams.java`. Keep it outside the Boot application’s source tree. One local listener stands in for both dependencies, with a path for each. It uses the JDK’s HTTP server so no additional service or library is needed.

```java
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;

public class QuoteUpstreams {

    public static void main(String[] args) throws IOException {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 8081), 0);
        server.createContext("/prices/42",
                exchange -> respond(exchange, "{\"priceCents\":2599}"));
        server.createContext("/stock/42",
                exchange -> respond(exchange, "{\"availableUnits\":7}"));
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        server.start();
    }

    private static void respond(HttpExchange exchange, String json) throws IOException {
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(200, body.length);
        try (var output = exchange.getResponseBody()) {
            output.write(body);
        }
    }
}
```

Start the fixture in one terminal. In the other, start your Boot project with the Maven plugin, then make the request from another shell.

```bash
java --add-modules jdk.httpserver demo/QuoteUpstreams.java
```

```bash
mvn spring-boot:run
```

```bash
curl -i http://localhost:8080/quotes/42
```

The success response is `200 OK` with `productId` `42`, `priceCents` `2599`, and `availableUnits` `7`. Stop the fixture and send the request again: with no listener on port `8081`, the outbound calls fail and the example returns `502`. To verify rejection separately, hold one admitted worker open in a test, fill the remaining slots, then submit another request. Use a test-controlled signal to hold and release the workers rather than relying on sleep durations to line up.

```mermaid
flowchart LR
    request["GET quote"] --> admission["Submit pricing; submit inventory only if pricing is admitted"]
    admission -->|A submission is rejected| busy["503"]
    admission -->|Both are admitted| results["Wait for combined result"]
    results -->|Both calls succeed| success["200 with quote"]
    results -->|Combined future reports a client failure before timeout| upstream["502"]
    results -->|MVC wait expires| timeout["MVC timeout"]
```
1. **GET quote** asks the controller for the product’s price and stock count together.
2. **Submit pricing; submit inventory only if pricing is admitted** makes the two admission attempts in order. If the pricing submission succeeds, the controller submits inventory without waiting for the price result.
3. If a submission is refused, the controller returns **503**. An earlier admitted task can still finish.
4. If both are admitted, Spring MVC begins **Wait for combined result** without retaining the original request dispatch thread.
5. If both calls succeed, MVC sends **200 with quote** containing both values.
6. If the combined result reports an outbound client failure before the MVC timeout, the exception handler sends **502**.
7. If the MVC wait expires first, **MVC timeout** ends that wait. It does not free a worker’s slot; that happens when the worker exits.

Keep this design when a request needs several independent blocking results and you can set a meaningful limit on the work. Prefer a direct call when a handoff buys nothing. Use durable messaging when the work must survive the caller or the process. The deciding question is not how many threads you can start. It is how much work you can admit and still respond predictably when a dependency slows down.

**Key points**
- Verify success, downstream failure, and local rejection as distinct paths.
- Keep outbound timeouts, MVC’s async result timeout, and executor admission separate.
- Make the HTTP result, concurrency limit, and failure behavior deliberate before tuning thread counts.
