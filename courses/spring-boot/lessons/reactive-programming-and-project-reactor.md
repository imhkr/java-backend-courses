# Reactive Programming and Project Reactor

Your order-status service needs to refresh 200 orders after a warehouse reconnects. The old implementation looks up one order at a time. Most of the elapsed time is spent waiting for the warehouse, not computing a status.

You try sending all 200 lookups at once. Now the warehouse has to absorb a burst, and results pile up when the caller reads more slowly than the lookups finish. Parallelism fixed the first symptom by moving the queue somewhere less visible.

Instead, you build a pipeline that can start up to eight lookups at a time, deliver each result as it becomes available, and stop asking for new work when the caller cancels. The limit is a choice you make, not a benefit you get automatically by changing the return type.

Project Reactor is a Java library for composing these pipelines. It gives you a way to express both the work and the rules for moving results between stages. The question to ask at each stage is: who starts the work, who can slow it down, and what happens when they leave?

**Reactive programming with Project Reactor means composing publishers that deliver values, completion, or failure to subscribers, with a protocol for requesting values and cancelling work.**

## Start With the Contract

A *publisher* is a source of values. An *operator* is a stage that wraps a publisher to transform, combine, or control its signals. A *subscriber* is the consumer on one subscription link. Many operators use an internal subscriber to receive upstream signals for each run, so the contract applies between stages as well as at the end of the pipeline.

Reactor gives you two main publisher types. A `Mono<T>` emits at most one value: use it for one warehouse lookup, which can produce a status, complete empty, or fail. A `Flux<T>` emits zero or more values: use it for the batch of statuses. Neither type promises a new thread, delayed execution, or a fresh result on every subscription. Those properties depend on how you built the source.

A *subscription* is the connection between one subscriber and its publisher. The publisher first supplies a `Subscription` through `onSubscribe`. The subscriber uses `request(n)` to grant demand for up to `n` more values. The publisher uses `onNext` to deliver a value and `onComplete` or `onError` to terminate. Completion and failure do not require demand. Silence is also possible: a source can remain subscribed without producing anything.

```mermaid
flowchart LR
    P["Publisher"] -->|"onSubscribe"| S["Subscriber"]
    S -->|"request or cancel"| P
    P -->|"onNext within demand"| S
    P -->|"onComplete or onError"| S
```
1. `Publisher` gives `Subscriber` a `Subscription` through `onSubscribe`, before delivering values.
2. `Subscriber` uses that subscription to request more values or cancel. A request grants permission; it does not promise that any values exist.
3. `Publisher` delivers `onNext` values within outstanding demand. Demand is counted in values, not bytes, and unused demand can carry forward.
4. `Publisher` ends normally with `onComplete` or unsuccessfully with `onError`. Cancellation is not a third terminal signal sent to `Subscriber`; it asks the publisher to stop, and work already in flight can race with it.

The ability of a consumer to regulate a producer through demand is called *backpressure*. Demand is local to each subscription link. A batch operator, for instance, can ask upstream for several items to produce one downstream batch. Backpressure is not a promise that every stage holds at most one item, nor can it make a warehouse undo work it has already accepted.

**Key points**
- Choose `Mono` or `Flux` by how many values the operation can emit.
- Demand grants permission to emit values; it does not guarantee that any exist.
- Cancellation travels upstream; values and terminal signals travel downstream.

## Build the Order Lookup Pipeline

Keep the example independent of HTTP and databases so you can see what Reactor contributes. The warehouse here is an in-process simulation. `Mono.delay` represents waiting without parking the thread that subscribes; it is not a warehouse client and does not perform network I/O.

Put these types in separate files under `com.example.orders`. Start with a record for the ID and the returned status.

```java
package com.example.orders;

public record OrderStatus(long orderId, String state) {
}
```

Use one `Mono` per lookup. `thenReturn` waits for successful completion of the timer, then emits the supplied status. An error from the timer would prevent that status from being emitted.

```java
package com.example.orders;

import java.time.Duration;
import reactor.core.publisher.Mono;

public final class WarehouseClient {

    public Mono<OrderStatus> lookup(long orderId) {
        return Mono.delay(Duration.ofMillis(25))
                .thenReturn(new OrderStatus(orderId, "READY"));
    }
}
```

`flatMap` maps each ID to an *inner publisher*, subscribes to those publishers, and merges their emitted values. The second argument limits the number of concurrent inner subscriptions for this particular batch subscription. Set it explicitly rather than letting a library default become your warehouse capacity policy.

```java
package com.example.orders;

import reactor.core.publisher.Flux;

public final class OrderStatusService {

    private static final int MAX_CONCURRENT_LOOKUPS = 8;

    private final WarehouseClient warehouse;

    public OrderStatusService(WarehouseClient warehouse) {
        this.warehouse = warehouse;
    }

    public Flux<OrderStatus> refresh(Iterable<Long> orderIds) {
        return Flux.fromIterable(orderIds)
                .flatMap(warehouse::lookup, MAX_CONCURRENT_LOOKUPS);
    }
}
```

```mermaid
flowchart LR
    I["Order IDs"] --> M["flatMap with limit 8"]
    M --> A["Lookup 101"]
    M --> B["Lookup 102"]
    A --> R["Merged statuses"]
    B --> R
```
1. `Order IDs` supplies IDs to `flatMap with limit 8` as the operator requests them.
2. `flatMap with limit 8` invokes the warehouse lookup for `Lookup 101` and subscribes to its `Mono`, occupying one slot.
3. `flatMap with limit 8` can start `Lookup 102` without waiting for `Lookup 101`, provided a slot is available. The two boxes illustrate two of the eight possible slots.
4. `Lookup 101` can contribute a value to `Merged statuses` as soon as it is ready and demand permits delivery.
5. `Lookup 102` contributes through the same merge, and it may arrive first. The arrows do not establish a result order.

The choice of operator changes the semantics. `map(warehouse::lookup)` would give you a `Flux<Mono<OrderStatus>>`; it would emit publishers as objects, not subscribe to them to get statuses. `concatMap` subscribes to one inner publisher at a time and preserves input order. `flatMapSequential` can start multiple lookups but delivers results in input order, so a slow first lookup can make later results wait in memory. Use ordinary `flatMap` when each result carries its own ID and callers do not need ordering.

Test the observable contract rather than an incidental completion order. This JUnit test uses a Reactive Streams `Subscriber` directly. Its `onSubscribe` callback records the subscription without requesting anything. The test then requests one result and waits for completion. The timed `get` calls bound the waits for the two futures, not time spent inside `subscribe` or `request`. The test checks the result and completion after making one request; it does not independently verify that no `onNext` arrived before that request.

```java
package com.example.orders;

import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.reactivestreams.Subscriber;
import org.reactivestreams.Subscription;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

class OrderStatusServiceTest {

    @Test
    void emitsAStatusWhenTheSubscriberRequestsIt() throws Exception {
        var service = new OrderStatusService(new WarehouseClient());
        var subscribed = new CompletableFuture<Subscription>();
        var result = new CompletableFuture<List<OrderStatus>>();

        service.refresh(List.of(101L)).subscribe(new Subscriber<OrderStatus>() {
            private final List<OrderStatus> statuses = new java.util.ArrayList<>();

            @Override
            public void onSubscribe(Subscription subscription) {
                subscribed.complete(subscription);
            }

            @Override
            public void onNext(OrderStatus status) {
                statuses.add(status);
            }

            @Override
            public void onError(Throwable failure) {
                result.completeExceptionally(failure);
            }

            @Override
            public void onComplete() {
                result.complete(List.copyOf(statuses));
            }
        });

        var subscription = subscribed.get(2, TimeUnit.SECONDS);
        try {
            assertFalse(result.isDone());
            subscription.request(1);
            assertEquals(List.of(new OrderStatus(101L, "READY")),
                    result.get(2, TimeUnit.SECONDS));
        }
        finally {
            subscription.cancel();
        }
    }
}
```

This test controls demand at the output. It does not assert that the warehouse starts only after that first request. `flatMap` can request work from its upstream independently of output demand. If starting a lookup is itself expensive or externally visible, distinguish “no result delivered yet” from “no lookup started yet.”

**Key points**
- `map` transforms a value; `flatMap` subscribes to the publisher produced for that value.
- Bound concurrent inner subscriptions explicitly, and choose ordering based on what callers need.
- Test demand and completion without treating a race between lookups as part of the contract.

## Under the Hood

*Assembly* is building the operator chain. *Subscription* connects a consumer to that chain and starts its per-subscription behavior. If a Spring application constructs `OrderStatusService` at startup, the constructor stores a client reference; it does not create a batch. Each call to `refresh` assembles a batch publisher. In this example, each subscription to that publisher can run the batch again.

The following trace uses one inner slot to show the call path. It omits the outer source's eventual completion and the other inner slots; a single inner completion does not mean the batch has finished.

```mermaid
sequenceDiagram
    participant C as Consumer
    participant F as Merge
    participant I as IDs
    participant T as Timer
    C->>F: subscribe
    F->>I: subscribe
    I-->>F: onSubscribe
    F-->>C: onSubscribe
    C->>F: request one
    F->>I: request eight
    I-->>F: onNext ID
    F->>T: subscribe to lookup
    T-->>F: onNext status
    F-->>C: onNext status
    T-->>F: onComplete lookup
```
1. `Consumer` subscribes to `Merge`, the `flatMap` stage, creating state for this run rather than changing the assembled publisher.
2. `Merge` connects to `IDs`, the iterable source it wraps.
3. `IDs` supplies `Merge` with a subscription so `Merge` can request IDs or cancel the source.
4. `Merge` supplies `Consumer` with its own subscription so it can account for downstream demand separately.
5. `Consumer` requests one result. That request can happen inside the consumer's `onSubscribe` callback; its position here illustrates one permitted call order.
6. `Merge` requests eight IDs as its initial upstream demand, based on the concurrency argument rather than the one result requested by `Consumer`.
7. `IDs` emits an ID synchronously in response. It can emit more within demand; the picture follows one.
8. `Merge` applies the lookup function and subscribes to the `Timer`-backed `Mono`, which schedules its delayed work.
9. `Timer` represents the full inner lookup chain. Its delayed signal triggers the status-producing stage, which sends the status back to `Merge`.
10. `Merge` delivers the status to `Consumer` against its outstanding demand. With no demand, it must hold the value rather than send it.
11. `Timer` completes the inner lookup. As inner work is consumed and removed, `Merge` can replenish upstream demand to admit more IDs. The downstream batch completes only when the outer source has completed and all remaining inner work and queued results are accounted for.

### From Method Call to Operator State

`Flux.fromIterable` wraps the iterable in Reactor's `FluxIterable`. `flatMap` wraps that source in `FluxFlatMap`, storing the mapper and concurrency settings. The assembled objects describe the pipeline. They do not yet contain the active inner subscriptions or the outstanding demand for a particular consumer.

At subscription time, Reactor connects stages using subscribers. The public signal contract comes from `org.reactivestreams.Subscriber` and `org.reactivestreams.Subscription`. Reactor's `CoreSubscriber` extends the subscriber contract with access to Reactor's per-subscriber `Context`. In this path, `FluxFlatMap.FlatMapMain` is the merge subscriber that listens to the outer source and also exposes a subscription to the downstream consumer. That is why it can distinguish “how many IDs may I start?” from “how many statuses may I deliver?”

When it subscribes to a non-scalar inner lookup such as this delayed `Mono`, the merge tracks an inner subscriber, `FluxFlatMap.FlatMapInner`. The merge tracks active inners, downstream demand, termination state, and queued values where necessary. When an inner emits, the merge can take a direct delivery path if demand and coordination permit. If several inners signal concurrently, or if demand runs out, queueing and a coordinated *drain* step let the merge deliver values serially. A drain is the pass that checks demand, takes available values from queues, and forwards them without overlapping callbacks to the same downstream subscriber.

### Where the Threads Change

For the iterable in this example, subscription and the initial synchronous ID emissions can run on the thread starting the subscription. A *scheduler* is Reactor's abstraction for executing or timing work. `Mono.delay` uses Reactor's parallel scheduler by default, so its delayed continuation runs from a scheduler worker. The timer's completion drives `thenReturn` and lets the status reach the merge without bringing the original subscribing thread back to finish the lookup.

The merge does not assign a dedicated thread to each order. Signals can arrive from different workers over the life of one subscription, but downstream `onNext` callbacks must be serialized. A downstream operator can therefore rely on having no overlapping `onNext` calls for that subscription; it cannot assume every call arrives on the same thread. Conversely, a pipeline with only synchronous sources and no scheduling boundary can run entirely on the subscribing thread.

`subscribeOn` schedules subscription and upstream work that runs as a consequence of that subscription. `publishOn` hands downstream signals across a scheduling boundary and runs subsequent synchronous callbacks on the chosen worker. It generally involves a queue, so adding it to every stage adds coordination and storage without making a synchronous callback nonblocking. In the warehouse example, neither is needed to make the timer asynchronous.

### See It Yourself

Add `TracedOrderStatusService` in a separate file for this experiment. `log` traces signals at the point where it is attached. Make both categories visible in `application.yml`, then run the test in an application or test setup that loads that configuration. For a plain unit test, enable the same categories in the test logging configuration.

```java
package com.example.orders;

import reactor.core.publisher.Flux;

public final class TracedOrderStatusService {

    private final WarehouseClient warehouse;

    public TracedOrderStatusService(WarehouseClient warehouse) {
        this.warehouse = warehouse;
    }

    public Flux<OrderStatus> refresh(Iterable<Long> orderIds) {
        return Flux.fromIterable(orderIds)
                .log("orders.ids")
                .flatMap(warehouse::lookup, 8)
                .log("orders.results");
    }
}
```

```yaml
logging:
  level:
    orders.ids: INFO
    orders.results: INFO
```

Use `TracedOrderStatusService` in place of `OrderStatusService` in the test. Look for the two sides of the demand boundary: the request for eight on `orders.ids` and the request for one on `orders.results`. Compare the thread names on the initial ID signal and the delayed status signal. To isolate cancellation, call `subscription.cancel()` instead of requesting a result or waiting for completion, and watch the cancellation propagate. Remove the signal logs after investigating; a log event per value can be expensive and can disclose payloads.

**Key points**
- Assembly describes the pipeline; subscription creates demand counters, inner state, and queues for a run.
- `flatMap` manages upstream admission separately from downstream delivery.
- Serialized downstream signals do not imply that one thread owns the entire pipeline.
- Place `log` on both sides of an operator to see how it changes demand and signals.

## Set Production Limits

The simulated timer is nonblocking. A *blocking call* holds its calling thread until it returns; putting one inside a Reactor operator does not change that behavior. If a callback runs on an *event loop*, a thread that services many I/O operations, holding it can delay unrelated connections as well as the current request. This is why a pipeline that seems fine with one test caller can stall under load.

### Isolate Blocking Dependencies

This example uses `Thread.sleep` to represent a synchronous legacy warehouse call. The wrong adapter evaluates the call before `Mono.just` receives its argument. It can delay even the creation of a publisher. The right adapter defers the call until subscription and runs it on `Schedulers.boundedElastic()`, a scheduler intended for blocking work with bounded execution capacity.

```java
package com.example.orders;

import reactor.core.publisher.Mono;
import reactor.core.scheduler.Schedulers;

public final class LegacyWarehouseAdapter {

    public Mono<OrderStatus> eagerLookup(long orderId)
            throws InterruptedException {
        return Mono.just(fetchBlocking(orderId)); // Blocks the caller now.
    }

    public Mono<OrderStatus> deferredLookup(long orderId) {
        return Mono.fromCallable(() -> fetchBlocking(orderId)) // Runs on subscription.
                .subscribeOn(Schedulers.boundedElastic());
    }

    private OrderStatus fetchBlocking(long orderId)
            throws InterruptedException {
        Thread.sleep(25);
        return new OrderStatus(orderId, "READY");
    }
}
```

A `flatMap` cap applies to one subscription, not the whole application. If 100 batches are active, a limit of eight permits up to 800 inner subscriptions across those batches; it does not guarantee 800 running calls or 800 available connections. Some work may wait in a scheduler or client queue. Set a separate shared admission limit if the warehouse can handle fewer calls than your batches can submit.

### Keep Slow Callers and Failures Local

An unbounded collection is a different failure mode. `collectList()` retains all results until completion, even if the operation's concurrency is bounded. That can be fine for a deliberately small batch. It is a poor default for a feed where the caller needs records as they arrive, or for a source that might never complete.

An error in an inner publisher normally fails a `flatMap` batch and cancels the other active work. That is a good contract when a partial result would be misleading. If partial success is useful, convert only the failures you know how to represent, inside the inner publisher. `onErrorResume` switches to a replacement publisher for a matching failure. Using it outside `flatMap` replaces the failed batch; it cannot resume the cancelled lookups.

```java
package com.example.orders;

import java.time.Duration;
import java.util.List;
import java.util.concurrent.TimeoutException;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

public final class OrderRefreshPolicy {

    private static final int MAX_CONCURRENT_LOOKUPS = 8;
    private static final Duration LOOKUP_TIMEOUT = Duration.ofMillis(200);

    private final WarehouseClient warehouse;

    public OrderRefreshPolicy(WarehouseClient warehouse) {
        this.warehouse = warehouse;
    }

    public Mono<List<OrderStatus>> collectBeforeReturning(Iterable<Long> ids) {
        return Flux.fromIterable(ids)
                .flatMap(warehouse::lookup, MAX_CONCURRENT_LOOKUPS)
                .collectList(); // Retains the whole result until completion.
    }

    public Flux<OrderStatus> streamWithTimeoutStatus(Iterable<Long> ids) {
        return Flux.fromIterable(ids)
                .flatMap(this::lookupWithTimeoutStatus, MAX_CONCURRENT_LOOKUPS);
    }

    private Mono<OrderStatus> lookupWithTimeoutStatus(long orderId) {
        return warehouse.lookup(orderId)
                .timeout(LOOKUP_TIMEOUT)
                .onErrorResume(TimeoutException.class,
                        failure -> Mono.just(new OrderStatus(orderId, "UNKNOWN")));
    }
}
```

```mermaid
flowchart LR
    I["Order ID"] --> L["Lookup with timeout"]
    L -->|"value"| R["READY status"]
    L -->|"timeout"| U["UNKNOWN status"]
    L -->|"other error"| F["Failed batch"]
    R --> M["Merged results"]
    U --> M
```
1. `Order ID` starts one `Lookup with timeout` when the merge admits it.
2. If `Lookup with timeout` emits the simulated warehouse value in time, that value becomes a `READY status`.
3. If `Lookup with timeout` times out, it cancels its upstream subscription and the recovery stage emits an `UNKNOWN status` for that ID.
4. Any other error reaches `Failed batch`, because the recovery stage only handles `TimeoutException` and the merge does not delay errors.
5. `READY status` reaches `Merged results` as a normal lookup result.
6. `UNKNOWN status` also reaches `Merged results`, allowing other orders to finish. It means the service did not learn the status, not that the warehouse reported an unknown state.

A Reactor timeout stops waiting for a signal. It does not prove that a remote server stopped processing a request, nor does it turn an interrupt-insensitive blocking call into a cancellable one. Set connection and request time limits in the real client too, and choose how clients should interpret incomplete results. Before adding retries, account for the extra work they can send to a dependency that is already saturated.

**Key points**
- Use a deferred source and a bounded scheduler for unavoidable blocking calls.
- Bound work across requests separately from `flatMap` concurrency within a request.
- Stream results when callers can consume them individually; collect only bounded results.
- Put recovery at the scope you intend to preserve: one lookup or the whole batch.

## What Reactive Programming Is NOT

```mermaid
flowchart TD
    Q["Reactive pipeline"] --> T["Thread choice is separate"]
    Q --> R["Repeat execution is possible"]
    Q --> C["Capacity still needs a limit"]
```
1. `Reactive pipeline` describes a signal contract and a composition model. It does not select an execution policy by itself.
2. `Thread choice is separate`: synchronous sources can run without a thread hop; asynchronous sources and scheduler boundaries can introduce one.
3. `Repeat execution is possible`: another subscription to a source that starts fresh work can repeat side effects.
4. `Capacity still needs a limit`: demand controls delivery at each subscription link, not the total work a dependency can handle.

### Not Another Thread for Every Item

A pipeline built from `Flux.fromIterable` and `map` can perform all its work on the subscribing thread. `flatMap` makes room for overlapping asynchronous operations, but it does not schedule a synchronous mapper on a worker pool. If you wrap an expensive CPU calculation in `Mono.just(calculate())`, the calculation has already run before the `Mono` exists. Measure CPU-bound work as CPU-bound work; more concurrent tasks do not create more cores.

### Not a Cached Result or a Fire-and-Forget Job

A *cold publisher* starts its source behavior afresh for each subscription. The iterable and delayed lookups in this lesson have that behavior. Reusing the `Flux` object does not share the lookup results. Starting an internal subscription to “kick things off” and then returning the same cold publisher can start the batch twice. It also makes the internal subscription independent of the caller's cancellation and error handling. Return the pipeline to the component that owns its lifecycle, and make sharing or caching a deliberate choice with a defined lifetime.

### Not a Requirement for a Spring Boot Service

If the application mostly calls blocking libraries, a straightforward imperative endpoint can be easier to operate. Java virtual threads let a blocking request use a familiar call stack without requiring a platform thread to remain dedicated to every wait. They do not remove database connection limits or downstream quotas either. Choose Reactor when the application benefits from composing asynchronous work, streaming partial results, or propagating demand and cancellation through the chain. Do not migrate a simple service just to change its return types.

**Key points**
- A publisher type tells you about value count, not which thread does the work.
- A cold publisher can repeat work on each subscription.
- Choose Reactor for a workload that benefits from its signal contract, not as a default upgrade.

## Putting It All Together

For the warehouse batch, start with the simplest contract that meets the caller's needs: accept a finite set of IDs, return one outcome per completed lookup, and make no promise about output order. Keep `OrderStatusService.refresh` responsible for composition. Give the application boundary ownership of subscription so it can tie the work to the caller's lifetime. In a reactive Spring web application, return the publisher to the framework rather than calling `subscribe()` inside the handler.

```mermaid
flowchart LR
    C["Caller"] -->|"supplies IDs"| S["Refresh pipeline"]
    B["Application boundary"] -->|"subscribes and requests"| S
    S -->|"admits up to eight"| W["Warehouse lookups"]
    W -->|"returns outcomes"| S
    S -->|"emits within demand"| B
    B -->|"delivers outcomes"| C
    B -->|"cancels on disconnect"| S
    S -->|"cancels active subscriptions"| W
```
1. `Caller` supplies the IDs that define the work for `Refresh pipeline`.
2. `Application boundary` subscribes to `Refresh pipeline` and requests values as permitted by its own consumption strategy.
3. `Refresh pipeline` admits up to eight concurrent inner subscriptions to `Warehouse lookups` for this batch.
4. `Warehouse lookups` return outcomes to `Refresh pipeline`, which applies the chosen error policy.
5. `Refresh pipeline` emits to `Application boundary` within downstream demand. Results that cannot yet be delivered may wait in operator queues.
6. `Application boundary` delivers those outcomes to `Caller` using the application's chosen transport and response format.
7. If the boundary detects a disconnect, `Application boundary` cancels `Refresh pipeline` rather than starting another batch or waiting for every remaining status.
8. `Refresh pipeline` cancels active subscriptions to `Warehouse lookups` and stops admitting IDs as cancellation propagates. Whether already-dispatched remote work stops depends on the client and server.

Before increasing the concurrency of eight, run a load test with multiple batches, a slow consumer, and a warehouse that sometimes stops answering. Track active lookups, time spent waiting to start them, timeouts, and cancellations. If the work is mostly waiting for a client connection or a shared limit, more `flatMap` slots will not create capacity. They will mostly let more work wait at once.

Keep the contract visible in tests. Verify normal completion, empty input, and cancellation separately. When testing partial results, make one lookup time out and another succeed, then assert that both ID-specific outcomes arrive without relying on their relative order. That combination tests the policy the caller actually depends on: which results it can receive, which failures it can recognize, and when it can stop waiting.

**Key points**
- Let the application boundary own subscription and cancellation.
- Choose concurrency, ordering, and error behavior as separate policies.
- Test with slow consumers and failing dependencies before raising concurrency.
