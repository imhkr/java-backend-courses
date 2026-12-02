# Spring WebFlux

A pricing endpoint on Spring MVC looks fine at 40 requests per second. Each call does two things: fetch the base price from the catalog service, then fetch stock from the inventory service. Tomcat has 200 worker threads, catalog answers in 20 ms, and p99 sits at 60 ms.

Then the catalog service slows to 400 ms during a sale. Nothing about your code changed, but every request now holds a Tomcat thread for 400 ms doing nothing. At roughly 500 requests per second the pool is empty, and new requests queue behind it. The health endpoint, which touches no database and no network, stops answering too, because it is waiting for the same exhausted pool.

Increasing a synchronous platform-thread pool from 200 to 500 lets more requests wait concurrently, at the cost of more thread resources and potentially more load on downstream services. It raises the ceiling without changing the fact that each waiting request occupies a worker.

One remedy is to stop occupying a worker while waiting for network I/O. The pricing pipeline describes two HTTP calls, a combination step, and a timeout. Reactor Netty can reuse pooled connections or open new ones as needed. While a call is pending, its event loop can service other channels assigned to it; incoming bytes drive the next steps in the pipeline.

That model has a price. One blocking call inside it stalls every connection sharing that thread, `ThreadLocal` does not automatically carry request state across thread hops, and a stack trace shows threads that have already moved on. Most WebFlux incidents come from not knowing these three things.

**Spring WebFlux is Spring's reactive web stack. It supports annotated controllers and functional endpoints on Reactor Netty or another supported server. Handlers can return Reactor's `Mono` and `Flux`; when the I/O path is non-blocking, no request worker has to wait for that I/O to complete.**

## The Problem HTTP Threads Create

In the synchronous Spring MVC example, a servlet worker executes the handler and remains occupied during both blocking outbound calls. This is a straightforward execution model, but enough blocked workers can delay unrelated requests. Servlet async processing is different: it can release the initial worker while the exchange is still open.

Reactor separates assembling a pipeline from subscribing to it. A deferred source such as `Mono.fromCallable` runs its callable when subscribed and requested, whereas `Mono.just(compute())` calls `compute()` during assembly. A hot source can also produce independently of a particular subscription. Subscription itself does not make work asynchronous or move it onto another thread.

```mermaid
flowchart TD
    A["Request arrives"] --> B{"Server stack in this comparison"}
    B -->|"Synchronous Spring MVC"| C["Servlet worker runs handler"]
    C --> D["Worker waits during blocking HTTP call"]
    D --> E["Worker pool can limit concurrency"]
    B -->|"WebFlux on Reactor Netty"| F["Event loop handles request"]
    F --> G["Subscription starts non-blocking work"]
    G --> H["Event loop services other channels while I/O is pending"]
```

1. A request arrives at a server whose web stack was selected at startup.
2. In the synchronous MVC example, a servlet worker runs the handler and remains occupied while the catalog call blocks.
3. If enough handlers wait at once, the worker pool can become the bottleneck.
4. In the Reactor Netty example, subscribing drives request handling and starts the non-blocking calls.
5. While the calls are pending, the event loop can service other channels. CPU, memory, connection pools, and downstream capacity can still limit concurrency.

Spring Boot's WebFlux starter uses Reactor Netty by default. Each event loop services many channels, using a selector with NIO or a native polling mechanism with a native transport. A pending non-blocking call does not occupy a worker, but it still uses in-flight state and can occupy a connection or stream slot. Enough slow calls can exhaust those resources.

This is why WebFlux is not a speed upgrade in the ordinary sense. Changing web stacks does not remove the 5 ms of computation in a CPU-bound request; framework and scheduling overhead can still differ. WebFlux can improve scalability when many requests spend most of their time in non-blocking I/O, but measure the result under representative load.

**Key points**
- A synchronous MVC handler occupies a servlet worker while it blocks; a Reactor Netty event loop can service many channels while non-blocking calls are pending.
- Deferred sources start work on subscription; work evaluated during assembly has already run.
- WebFlux helps when requests wait on I/O, not when they burn CPU.

## Your First Reactive Controller

A `Mono<T>` can emit at most one item; a `Flux<T>` can emit any number. Either can be cold or hot, depending on how it is created. Under Reactive Streams, the publisher calls `onSubscribe`, and the subscriber uses the supplied `Subscription` to request items or cancel. `onNext` requires demand; `onComplete` and `onError` do not. A publisher can also remain active without terminating.

Here is the pricing endpoint from the opening story on the blocking stack.

```java
package com.example.pricing;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;

@RestController
public class BlockingPricingController {

    private final RestClient catalog;
    private final RestClient inventory;

    public BlockingPricingController(RestClient.Builder builder) {
        this.catalog = builder.baseUrl("http://catalog:8081").build();
        this.inventory = builder.baseUrl("http://inventory:8082").build();
    }

    @GetMapping("/prices/{sku}")
    public Price price(@PathVariable String sku) {
        Price base = catalog.get().uri("/prices/{sku}", sku)
                .retrieve()
                .body(Price.class);
        Integer stock = inventory.get().uri("/stock/{sku}", sku)
                .retrieve()
                .body(Integer.class);
        return base.withStock(stock == null ? 0 : stock);
    }
}

record Price(String sku, long amountMinor, int stock) {
    Price withStock(int newStock) {
        return new Price(sku, amountMinor, newStock);
    }
}
```

The same endpoint on WebFlux, with `WebClient`, a deadline on the slow dependency, and a fallback for the optional one.

```java
package com.example.pricing;

import java.time.Duration;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.reactive.function.client.WebClient;
import reactor.core.publisher.Mono;

@RestController
public class ReactivePricingController {

    private final WebClient catalog;
    private final WebClient inventory;

    public ReactivePricingController(WebClient.Builder builder) {
        this.catalog = builder.baseUrl("http://catalog:8081").build();
        this.inventory = builder.baseUrl("http://inventory:8082").build();
    }

    @GetMapping("/prices/{sku}")
    public Mono<Price> price(@PathVariable String sku) {
        Mono<Price> base = catalog.get()
                .uri("/prices/{sku}", sku)
                .retrieve()
                .bodyToMono(Price.class)
                .timeout(Duration.ofMillis(800));
        Mono<Integer> stock = inventory.get()
                .uri("/stock/{sku}", sku)
                .retrieve()
                .bodyToMono(Integer.class)
                .onErrorReturn(0);
        return Mono.zip(base, stock, (price, available) -> price.withStock(available));
    }
}
```

The controller returns a pipeline without waiting for either response. When the zip is subscribed, the two asynchronous HTTP calls can overlap; `zip` does not create threads or guarantee that both calls run to completion. The catalog branch signals a timeout if it has not emitted a decoded `Price` or terminated within 800 ms of subscription. This timer does not renew on each byte, and retrying that branch starts a new timer. Inventory errors become `0`, but empty inventory completion does not. The catalog timer does not put a deadline on inventory or on the combined result.

```mermaid
flowchart LR
    A["Controller returns assembled Mono"] --> S["Response handling subscribes to Mono.zip"]
    S --> B["Catalog GET; 800 ms catalog timeout"]
    S --> C["Inventory GET; error becomes 0"]
    B -->|"Price"| Z["Both branches emit a value"]
    C -->|"Stock or 0"| Z
    Z --> F["withStock emits combined Price"]
    B -->|"Error or timeout"| X["Zip fails"]
    B -->|"Empty completion"| E["Zip completes empty"]
    C -->|"Empty completion"| E
```

1. The controller assembles and returns the zip without sending either HTTP request.
2. Subscription to the response body drives the zip, allowing the asynchronous calls to overlap.
3. Catalog errors, including its timeout, can fail the zip. An inventory error becomes a zero stock value.
4. If either branch completes empty before a combined value can be produced, the zip completes empty.
5. If both branches emit a value, `withStock` builds the price that the response handler can write.

Because assembly is cheap and side-effect free, you can build this pipeline per request with no connection opened. The socket is acquired on subscription and released when the response completes or is cancelled.

The same style is available without annotations, through functional endpoints. A `RouterFunction` takes a `ServerRequest` and returns a `Mono` containing a matching `HandlerFunction`, or an empty `Mono` when there is no match. A route builder can use a `RequestPredicate` to make that decision. The handler returns a `Mono` of its response type, and WebFlux discovers `RouterFunction` beans alongside annotated controllers. It suits generated routes and composition better than introspection.

**Key points**
- `Mono` is zero-or-one and `Flux` is zero-to-many; neither type alone tells you when the source starts producing.
- `Mono.zip` combines values and lets asynchronous calls overlap; it does not turn synchronous calls into concurrent work.
- A `timeout` covers the whole signal once per subscription; it does not renew per byte.

## Under the Hood

This section traces one `GET /prices/S-1` from the socket to the bytes going back out, naming the classes that do each step.

**Startup.** `NettyReactiveWebServerFactory` creates a Reactor Netty `HttpServer`. Reactor Netty uses `ReactorHttpHandlerAdapter` as its request callback. That adapter delegates to Spring's `HttpHandler`, typically `HttpWebHandlerAdapter`, which wraps the `WebHandler` chain. `WebHttpHandlerBuilder` assembles that chain from the application context in a fixed order: `ExceptionHandlingWebHandler` outermost, then `FilteringWebHandler` holding every `WebFilter`, then `DispatcherHandler`. Separately, `RequestMappingHandlerMapping.afterPropertiesSet()` discovers annotated controller methods and registers their `RequestMappingInfo` and `HandlerMethod` pairs. A `HandlerMethod` identifies a Java method and its bean or bean name. `RequestMappingHandlerAdapter` uses the configured argument resolvers; `DispatcherHandler` selects a result handler after invocation. Neither is stored in the route entry. The port is bound later, in `start()`, called from `WebServerStartStopLifecycle` during `finishRefresh()`. As on the servlet side, normal eager singleton initialization has completed before the server starts listening. A slow eager bean delays startup, and a failing eager bean can abort it. Lazy or scoped beans can still be created later.

**Per request.** An event loop thread reads the request from a channel. `ReactorHttpHandlerAdapter` adapts the Netty request and response into `ReactorServerHttpRequest` and `ReactorServerHttpResponse`, then calls `HttpWebHandlerAdapter.handle`. That method creates a `DefaultServerWebExchange`, which exposes the request, response, attributes, session, and locale. It invokes the web handler to obtain the handling publisher and returns a composed `Mono<Void>` through the adapter. Reactor Netty subscribes to that publisher. The request line and headers have already been decoded and adapted before that subscription; the body is read later, on demand.

**Dispatch.** `DispatcherHandler` consults the ordered `HandlerMapping` instances and uses the first match. `RequestMappingHandlerMapping` matches the registered request conditions and supplies a `HandlerMethod`, not a servlet-style chain of interceptors. `RequestMappingHandlerAdapter` uses `InvocableHandlerMethod` to resolve arguments and invoke the controller as part of a `Mono<HandlerResult>`. The controller method runs to return its own `Mono<Price>`; that publisher is then carried in the `HandlerResult`. With the simple path-variable resolver and no scheduling boundary, invocation normally runs on the request event loop. Asynchronous argument resolution or configured scheduling can change the invocation thread.

```mermaid
sequenceDiagram
    participant N as Netty loop
    participant A as HttpWebHandlerAdapter
    participant D as DispatcherHandler
    participant C as PricingController
    participant W as WebClient
    N->>A: handle request
    A->>D: invoke WebHandler chain
    D->>C: invoke handler method
    C-->>D: return Mono, no I/O yet
    D->>D: result handler subscribes, headers not yet written
    C->>W: subscription reaches WebClient, HTTP calls sent
    W-->>C: onNext Price
    C-->>D: onComplete
    D->>N: commit headers and write encoded body
```

1. The Netty event loop thread hands the request to `HttpWebHandlerAdapter`.
2. That adapter creates the exchange and invokes the `WebHandler` chain; Reactor Netty subscribes to the returned `Mono<Void>`, which reaches `DispatcherHandler`.
3. `DispatcherHandler` finds the `HandlerMethod` and invokes it through `RequestMappingHandlerAdapter`.
4. The controller returns a `Mono<Price>` that has performed no I/O yet.
5. The framework selects a result handler and subscribes to the returned publisher.
6. The subscription reaches the first `WebClient` call, which is where a socket is actually acquired.
7. When the catalog responds, `onNext` delivers the `Price` on the same event loop thread family.
8. `onComplete` marks the pipeline finished, so the exchange can complete.
9. The encoded bytes are written to the Netty channel, back on the event loop.

**Writing the response.** For an annotated `@ResponseBody` result, `ResponseBodyResultHandler` selects an `HttpMessageWriter` based on the element type and negotiated media type. A JSON writer delegates encoding to the configured Jackson encoder. The handler returns a `Mono<Void>` representing the write; the writer supplies the encoded body to `ReactorServerHttpResponse`, which sends it through Reactor Netty. A response with a body commits as writing begins, not when the body publisher finishes. `setComplete()` can commit a response that has not yet been committed, such as one without a body. Streaming and flushing depend on the writer and media type; operator queues, encoded buffers, and transport buffers can all affect how quickly channel writability influences upstream demand.

**Errors.** During annotated dispatch, `RequestMappingHandlerAdapter` supplies the mechanism for eligible `@ExceptionHandler` methods, including methods in controller advice. An unhandled error can reach `ExceptionHandlingWebHandler`, which tries ordered `WebExceptionHandler` beans, including status handling for `ResponseStatusException`. A `ProblemDetail` is a response body an error handler can produce, not a handler itself. After commit, status and headers cannot change. An unhandled failure may abort the response, but a stream can handle an upstream failure in-band, for example by emitting an SSE error event while the connection is still usable.

**Why `ThreadLocal` fails.** Nothing ties a request to a thread any more: the continuation after an HTTP call may run on a different event loop thread than the method that started it. Reactor carries per-request data in its `Context`, attached with `contextWrite` and read with `deferContextual`. With Micrometer Context Propagation on the classpath, `Hooks.enableAutomaticContextPropagation()` enables restoration of registered thread-local values for new subscriptions. To expose a request ID through MDC, register an accessor that bridges the relevant context entry to MDC. Adding an arbitrary Reactor `Context` key alone does not populate MDC.

### See It Yourself

Set `logging.level.org.springframework.web=DEBUG` and `logging.level.reactor.netty=DEBUG`. The second shows client connection creation and response receipt; the first shows dispatch and result handling. Put `Thread.currentThread().getName()` inside the controller and inside a `.map` after the `WebClient` call. Compare the observed names rather than assuming they match. `reactor-http-nio-*` is an example for the NIO transport; native transports and scheduler boundaries can give different names.

For a step-level trace, set breakpoints at `HttpWebHandlerAdapter.handle`, `RequestMappingHandlerAdapter.handle`, `InvocableHandlerMethod.invoke`, and `ResponseBodyResultHandler.handleResult`. The first shows exchange creation and assembly of the handling publisher; the later breakpoints show dispatch, invocation, and result handling.

For the pipeline itself, enable `Hooks.onOperatorDebug()` before assembly in a test. It captures assembly traces that Reactor can attach to errors as suppressed diagnostic information, in addition to the original stack trace. In production, a named `checkpoint("price lookup")` can identify where an upstream error was observed without capturing a full assembly stack. Use `checkpoint("price lookup", true)` if that checkpoint needs a stack trace.

To detect blocking calls in tests, use a Java 25-compatible BlockHound setup with `io.projectreactor.tools:blockhound` and `BlockHound.install()`. It reports instrumented blocking operations, such as `Thread.sleep`, when called on a thread it recognizes as non-blocking. A JDBC call is detected only if its execution hits a monitored operation; a clean test does not prove no blocking occurred.

**Key points**
- Startup registers mappings and assembles the handler chain; each request has its own exchange, dispatch, and result handling.
- The framework invokes the controller to obtain its publisher; work deferred inside that publisher runs when the response-writing path subscribes.
- The selected writer and media type determine streaming and flush behavior; buffering can still occur.
- Use Reactor `Context` for data that must follow the subscription across thread hops, or exchange attributes where the exchange is available.

## Blocking Work, Backpressure and Errors in Production

### Moving blocking work off the loop

The most common WebFlux bug is a blocking call sitting in a reactive chain. Spring Data JPA exposes blocking operations. Treat the JDBC call as blocking regardless of the driver's internal implementation. If a `Mono` pipeline calls it on an event loop thread, that thread stops serving every other channel assigned to it.

```java
package com.example.pricing;

import java.time.Duration;
import java.util.List;
import org.springframework.stereotype.Service;
import reactor.core.publisher.Mono;
import reactor.core.scheduler.Schedulers;

@Service
public class PriceArchive {

    private final JdbcPriceRepository repository;

    public PriceArchive(JdbcPriceRepository repository) {
        this.repository = repository;
    }

    public Mono<List<Price>> all() {
        return Mono.fromCallable(repository::findAll)                 // blocking body, deferred
                .subscribeOn(Schedulers.boundedElastic())             // runs on a reusable boundedElastic worker
                .timeout(Duration.ofSeconds(2));                      // bounds the wait
    }
}

interface JdbcPriceRepository {
    List<Price> findAll();
}
```

The default shared `boundedElastic` scheduler reuses platform threads, grows up to ten times the available processor count by default, and has bounded queues. `subscribeOn` schedules subscription and, for this synchronous `fromCallable` source, runs the callable there. It does not pin later asynchronous emissions to that scheduler. The archive timeout includes time spent waiting for a worker; cancellation need not stop a running JDBC query, so configure a database or driver timeout if the query itself needs a deadline.

Use `subscribeOn` next to a deferred blocking source to make offloading explicit. `publishOn` normally shifts downstream signal processing, such as a later CPU-heavy `map`. There is an important exception: Reactor optimizes a `publishOn` applied directly to `Mono.fromCallable` and schedules the callable itself. Neither operator can move work already evaluated while assembling `Mono.just(...)`.

```mermaid
sequenceDiagram
    participant E as Reactor Netty event loop
    participant B as boundedElastic worker
    participant J as JDBC repository
    participant W as Response writing path
    E->>B: subscribeOn schedules the deferred source
    B->>J: run blocking findAll
    J-->>B: return rows
    B->>W: emit rows on the successful path
    W->>E: submit outbound data for channel I/O
```

1. The response body subscription reaches the archive `Mono` on the event loop in this example.
2. `subscribeOn` schedules the deferred source on `boundedElastic` without waiting for its result.
3. The worker runs `findAll` and blocks in JDBC.
4. On success, the worker emits the rows. No `publishOn` in this pipeline sends that signal back to the event loop.
5. Downstream processing can run on the worker; Reactor Netty handles channel I/O on the channel's event loop.

The wrong way is to call a blocking method and unwrap it:

```java
package com.example.pricing;

import java.util.List;
import org.springframework.stereotype.Service;

@Service
public class BlockingBridge {

    private final PriceArchive archive;

    public BlockingBridge(PriceArchive archive) {
        this.archive = archive;
    }

    public List<Price> all() {
        return archive.all().block();   // on an event loop thread this throws IllegalStateException
    }
}
```

When `archive.all().block()` reaches Reactor's blocking wait on a Reactor Netty event loop, Reactor rejects it with `IllegalStateException`. The guard checks the calling thread, not where the JDBC work runs. It does not guard ordinary Java blocking calls such as `Thread.sleep()` or `Future.get()`. Return the `Mono` rather than waiting for it on the event loop.

### Backpressure that stops at the socket

Reactive Streams lets a consumer request three more items. HTTP/1.1 does not carry that item-level demand. A slow reader can fill receive buffers, shrink the advertised TCP window, and eventually reduce writability on the server. Reactor Netty can use channel writability to throttle outbound demand, but data may already be queued and a hot producer may not respond to that demand. A slow stream still occupies a connection and buffers.

Set an explicit codec buffering limit where appropriate. A codec can throw `DataBufferLimitException` when it exceeds that limit, but the limit is not a cap on total stream size or on collections built by application operators. `collectList()` waits for completion and accumulates items itself. For an ongoing feed, choose a streaming format such as `text/event-stream` or newline-delimited JSON, and define an overflow policy if the source cannot honor demand.

```yaml
server:
  port: 8080
spring:
  application:
    name: pricing-service
  webflux:
    base-path: /api
  http:
    codecs:
      max-in-memory-size: 1MB
logging:
  level:
    org.springframework.web: DEBUG
    reactor.netty.http.client: DEBUG
```

### Errors, timeouts and retries

Use a pipeline timeout for the caller's budget and configure the client's transport timeouts for distinct waits, such as TCP connection establishment and gaps between response reads. A pipeline timeout cancels the local upstream subscription; it does not guarantee the remote operation stops. `retryWhen(Retry.backoff(3, Duration.ofMillis(100)))` can resubscribe to the call up to three times. Filter for transient failures and retry only when repetition is safe. A POST may be safe to repeat if the server enforces idempotency with a request key; without that guarantee, a timed-out write may already have succeeded.

Errors after the response starts streaming cannot change the status code, so map them early: `onErrorMap` to a domain exception plus a `@ExceptionHandler` returning `ProblemDetail`, or `onErrorResume` with a fallback body. Log at the edge where the request is known, and carry the request id in the Reactor `Context` so it survives thread hops.

### Two starters, one stack

With `spring-boot-starter-webmvc` and `spring-boot-starter-webflux` both on the classpath, Boot defaults to the servlet application type. MVC serves inbound requests, and `WebClient` is still available for outbound calls. MVC can also adapt reactive controller return types without switching its server stack. The old `spring-boot-starter-web` still resolves but is deprecated in favor of `spring-boot-starter-webmvc`. Setting `spring.main.web-application-type=reactive` selects the reactive application type; servlet filters and blocking data access still need separate consideration.

**Key points**
- `subscribeOn(boundedElastic)` is the standard bridge for blocking JDBC; `block()` on a loop thread is a bug.
- Backpressure over HTTP is limited; keep the codec limit explicit and stream instead of collecting.
- Apply timeouts at the pipeline and the socket; retry only idempotent calls.
- Both web starters present means servlet wins unless you force the type.

## What Spring WebFlux Is NOT

### It is not a faster MVC

Switching to WebFlux changes the threading model, not the throughput of the same blocking code. A controller that calls JPA on an event loop thread is slower and less stable than the MVC version, because one stall now affects many connections. For a JDBC-bound workload, options include MVC with a tuned pool or virtual threads, offloading JDBC to `boundedElastic`, or a reactive driver such as R2DBC.

### It is not automatic backpressure

The Reactive Streams contract is honoured inside the JVM, but HTTP/1.1 gives a browser no way to request three more items. A `Flux` to a slow client is throttled by TCP and channel writability, not by the client's demand. Do not design a protocol that depends on the client pacing the server.

### It is not the default stack

MVC is the default when both web stacks are present and is a straightforward choice for synchronous handlers using blocking libraries. A `ThreadLocal` is visible on its own thread, but does not automatically follow an asynchronous handoff in MVC either. Consider WebFlux when many concurrent non-blocking calls or long-lived streams make occupied workers a demonstrated bottleneck.

```mermaid
flowchart TD
    A["Existing servlet app"] --> B{"Concurrent I/O waits exhaust workers under load?"}
    B -->|"No"| C["Measure the actual bottleneck"]
    B -->|"Yes"| D{"Can the team operate a non-blocking path?"}
    D -->|"No"| E["Tune the MVC path and retest"]
    D -->|"Yes"| F["Prototype one endpoint in a reactive app"]
    F --> G["Compare p99, worker usage, and memory under load"]
```

1. Measure whether concurrent waits actually exhaust the worker pool. If not, investigate the bottleneck you observe.
2. If they do, assess whether the team can build and operate a non-blocking path. Tuning MVC may be the better first step.
3. For a WebFlux pilot, run one representative endpoint in a reactive application rather than assuming a reactive return type changes the MVC dispatcher.
4. Compare p99 latency, worker usage, and memory under the same load and downstream slowdown.

**Key points**
- WebFlux is a different threading model, not a faster copy of MVC.
- Backpressure is real inside the JVM and approximate over HTTP/1.1.
- MVC remains the default; adopt WebFlux for I/O fan-out with evidence.

## Putting It All Together

The mental model is short. A request creates a pipeline; the framework subscribes; threads are borrowed for work, not held for waiting; results arrive as signals; the response is written as those signals arrive. Everything else — `WebClient`, `zip`, `timeout`, `subscribeOn` — is composition inside that model.

For a first pilot, implement one fan-out endpoint in a reactive application using `WebClient` and `Mono.zip`. Put a deadline on each call and offload any remaining blocking JPA work to `boundedElastic`. Under the same downstream slowdown, compare p99 latency, worker usage, memory, and outbound saturation. Lower worker usage may help even if downstream latency is unchanged, but measure rather than assuming a win.

```mermaid
stateDiagram-v2
    [*] --> Assembled: controller returns pricing publisher
    Assembled --> Waiting: response path subscribes to zip
    Waiting --> Waiting: inventory error supplies zero
    Waiting --> Ready: price and stock values available
    Waiting --> Empty: a branch completes empty
    Waiting --> Failed: catalog error or catalog timeout
    Waiting --> Cancelled: downstream cancels
    Ready --> [*]: combined price emitted
    Empty --> [*]: no price emitted
    Failed --> [*]: error propagated
    Cancelled --> [*]
```

1. The controller assembles the pricing publisher during request handling. Subscription to that publisher starts the deferred calls.
2. No dedicated worker waits for the non-blocking network I/O.
3. An inventory error supplies zero; the zip still needs a catalog value.
4. Two values produce a combined price. Empty completion produces no price, and a catalog error or timeout propagates to the framework.
5. If catalog succeeds but inventory never emits or terminates, the shown zip remains pending unless something else cancels it.

Review checklist: every outbound call has a timeout, no `block()` is reachable from a request path, request state lives in the `Context`, codec limits are set, and errors that need a different HTTP status are mapped before the response commits.

**Key points**
- Migrate one fan-out endpoint first and compare measurements.
- Non-blocking I/O does not reserve a request worker while it waits; offloaded JDBC still occupies a worker.
- Timeouts, fallbacks and context propagation belong to the pipeline, not bolted on after.
