# Gateway Filters

An order service moves from `/api/orders/A-1042` to `/orders/A-1042`. You can update the gateway so clients keep their old URL. Then a second requirement arrives: the order service must log a support ID for each forwarded request, and the gateway must return that same ID to the customer. The gateway should also return an ID for requests it rejects locally, even though those requests have no order-service log.

The first implementation puts both changes in the order service. That works until the next service needs the same support ID. Now two teams own different versions of a rule that should apply at the public entry point. Neither service can add that ID to an error the gateway returns before forwarding the request.

Move the shared rule to the API gateway, the application that receives public HTTP requests and forwards them to backend services. Keep the path change on the order route, a rule that matches a request and selects its destination. Now the gateway owns the public URL and the support ID, while the order service still owns order behavior.

The difficult part is not setting a header. It is knowing which request gets forwarded, which code runs if you stop forwarding, and when it becomes too late to change the response.

**A gateway filter is an ordered step on a matched route that can inspect or change an HTTP exchange, pass it to the next step, or finish it without contacting the backend.**

## Decide Where the Rule Belongs

An HTTP exchange is one incoming request and its outgoing response. In Spring Cloud Gateway Server WebFlux, a `GatewayFilter` applies to a particular route, while a `GlobalFilter` joins the chain for every matched gateway route. That last qualification matters: a request that matches no gateway route does not enter the gateway filter chain.

Use a route filter when the rule depends on the public contract for one backend. The order route removes `/api`; a customer route might keep it. A global filter fits the support ID because you want one gateway-wide rule for generating and forwarding it. Neither filter needs to know whether order `A-1042` exists.

A filter can call the next step or finish the exchange itself. Finishing without calling the next step is called **short-circuiting**. Short-circuit before routing to prevent a backend call; stopping the chain does not undo work an earlier filter already started. Rejecting a request on a selected route does not make the gateway try another route.

```mermaid
flowchart TD
    Request["Incoming request"] --> Match["Find a route"]
    Match -->|No match| Other["Other handler or not found"]
    Match -->|Match| Chain["Gateway filter chain"]
    Chain -->|Continue to routing| Backend["Attempt backend request"]
    Chain -->|Short-circuit before routing| Local["Gateway response"]
```
1. **Incoming request** reaches the gateway at its public URL.
2. **Find a route** checks the incoming request against route matching rules, before any gateway filter rewrites the path.
3. With **No match**, **Other handler or not found** handles the request: a different WebFlux handler can claim it, or the application can return a not-found response.
4. With a **Match**, **Gateway filter chain** runs the global and route-specific steps for the selected route.
5. If the filters **Continue to routing**, the gateway attempts to send the request to the backend.
6. If a filter chooses **Short-circuit before routing**, the gateway completes the response locally without a backend call.

Here is the route for a gateway using `spring-cloud-starter-gateway-server-webflux`. Put this configuration in `application.yml`. For the examples, the gateway listens on port `8080` and a separate order service listens on port `8081`.

```yaml
server:
  port: 8080

spring:
  cloud:
    gateway:
      server:
        webflux:
          routes:
            - id: orders
              uri: http://localhost:8081
              predicates:
                - Path=/api/orders/**
              filters:
                - StripPrefix=1
```

`Path` is a route predicate: a yes-or-no condition for selecting a route. `StripPrefix` is a filter factory supplied by the gateway. A filter factory turns route configuration into a filter. Here, `1` tells it to remove one path segment, so `/api/orders/A-1042` matches the predicate and becomes `/orders/A-1042` before forwarding. A public request directly to `/orders/A-1042` does not match this route. The rewrite is not a redirect: the client keeps the original URL and makes only one request.

Use built-in filters when they express the policy clearly. A one-segment rewrite does not need a custom Java filter. Write Java when the rule needs a per-request decision, such as generating an ID, enforcing a header contract, or deciding whether to continue.

**Key points**
- Route predicates select a route before gateway filters run.
- A `GatewayFilter` belongs to a route; a `GlobalFilter` applies to matched gateway routes.
- A short-circuit before routing prevents forwarding. Short-circuiting does not trigger another route lookup.

## Carry One ID Across the Exchange

A support ID is a value a person can quote so an operator can find the corresponding request. In this example, the gateway creates it and owns the `X-Request-Id` header. It replaces any client-supplied value rather than letting callers choose the ID that appears in service logs. The orders service may log that value, but it must not treat it as proof of identity.

There are two distinct operations. The gateway passes the ID on a decorated request, a wrapper that exposes changed request data without modifying the original request. It also registers a response action to set the same ID just before the response is committed. **Commit** is the point at which the server applies the response status and headers for sending; after that, changing the headers is too late.

```java
package com.example.gateway;

import java.util.UUID;
import org.springframework.cloud.gateway.filter.GatewayFilterChain;
import org.springframework.cloud.gateway.filter.GlobalFilter;
import org.springframework.core.Ordered;
import org.springframework.http.server.reactive.ServerHttpRequest;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ServerWebExchange;
import reactor.core.publisher.Mono;

@Component
public final class RequestIdFilter implements GlobalFilter, Ordered {

    private static final String HEADER = "X-Request-Id";

    @Override
    public int getOrder() {
        return -100;
    }

    @Override
    public Mono<Void> filter(ServerWebExchange exchange, GatewayFilterChain chain) {
        String requestId = UUID.randomUUID().toString();

        ServerHttpRequest forwardedRequest = exchange.getRequest()
                .mutate()
                .headers(headers -> headers.set(HEADER, requestId))
                .build();

        exchange.getResponse().beforeCommit(() -> Mono.fromRunnable(() ->
                exchange.getResponse().getHeaders().set(HEADER, requestId)));

        // Pass the exchange containing the replacement request.
        return chain.filter(exchange.mutate().request(forwardedRequest).build());
    }
}
```

`ServerWebExchange` holds the request and response that WebFlux exposes to the filters. `mutate()` builds a wrapper for the next filter to use. If you build `forwardedRequest` but call `chain.filter(exchange)`, the next step still sees the original request. The wrapper changes what later steps see; it does not change what earlier ones already read. It also delegates to the same response, so you do not need a response wrapper to set this header.

`Mono<Void>` is Reactor’s representation of work that completes or fails without emitting a value. The filter returns this work to the framework. It does not call `subscribe()` to start forwarding independently. The `beforeCommit` callback returns deferred work too: `Mono.fromRunnable` sets the header when the response executes that callback, not when the filter registers it. Setting rather than appending gives this gateway policy one header value, even if the backend included its own `X-Request-Id`.

```mermaid
flowchart LR
    Client["Client request"] --> Filter["RequestIdFilter"]
    Filter -->|"Pass decorated request"| Chain["Remaining chain"]
    Chain -->|"On a routed request"| Order["Order service"]
    Chain -->|"When response commits"| Commit["Before-commit action"]
    Commit -->|"Set gateway ID"| Response["Client response"]
```
1. **Client request** enters the matched chain, possibly carrying a caller-chosen `X-Request-Id`.
2. **RequestIdFilter** generates the gateway ID, puts it on a decorated request, and registers the response action.
3. **Remaining chain** receives the decorated request. URL rewriting and routing work with that request, not the original one.
4. **Order service** sees the gateway ID if the chain forwards the request. A later filter can instead end the response locally.
5. **Before-commit action** runs when the shared response commits, whether a backend or a later filter supplied the response.
6. **Client response** carries the gateway ID if it commits after registration. A request that never entered the filter has no such guarantee.

The filter is a singleton: many requests can call the same instance. The ID stays in a method-local variable captured by the callback, not an instance field. If you put it in a field, request B could replace the value before request A commits. The client would then receive an ID that did not match the one forwarded for request A.

If your organization already defines which proxies may supply a trusted support ID, replacing it at each hop can make logs harder to join. Decide which entry point owns the ID and where it is preserved. This example assumes the public gateway is that entry point.

**Key points**
- Replace untrusted header values with `set`; do not append a second ID.
- Pass the exchange wrapper that contains the changed request.
- Register response-header changes before commit and keep request state out of singleton fields.

## Under the Hood

Start with the two lines that determine what this gateway does: `StripPrefix=1` in `application.yml` and `return chain.filter(...)` in `RequestIdFilter`. One becomes a configured path-rewriting step; the other says where the current filter hands control to the rest of the chain. They meet after a route has been selected.

When Spring starts the application, it creates the singleton `RequestIdFilter` bean. The gateway's `FilteringWebHandler` collects global filters and adapts them to the route filter interface so both kinds can participate in one chain. The wrapper preserves the `Ordered` value, so this filter contributes order `-100`.

The YAML route starts as a `RouteDefinition`, the configuration data for the route. When route definitions are materialized into runtime `Route` objects, `RouteDefinitionRouteLocator` resolves names such as `StripPrefix` against the registered `GatewayFilterFactory` instances. It binds `1` to the factory's configuration and calls `StripPrefixGatewayFilterFactory.apply` to create the filter. The resulting route holds the destination, a predicate, and a list of filters. That work belongs to route loading, not to executing `StripPrefix` on each request. A route refresh can build a new route without recreating your singleton global filter.

At request time, WebFlux's `DispatcherHandler` consults its handler mappings. `RoutePredicateHandlerMapping` checks the incoming `ServerWebExchange` against routes. For a match, it stores the selected `Route` in the exchange's attributes, a per-exchange map used to pass internal data between components. It then returns `FilteringWebHandler` as the handler for this exchange.

```mermaid
sequenceDiagram
    participant Dispatch as WebFlux dispatcher
    participant Mapping as Route mapping
    participant Handler as Filter handler
    participant ID as ID filter
    participant Writer as NettyWriteResponseFilter
    participant Route as Rewrite and routing filters
    participant Orders as Orders
    participant Response as Shared gateway response
    participant Action as Before-commit action
    Dispatch->>Mapping: Look up handler
    Mapping->>Mapping: Match and store route
    Mapping-->>Dispatch: Return FilteringWebHandler
    Dispatch->>Handler: Invoke handler through its adapter
    Handler->>Handler: Obtain sorted combined list
    Handler->>ID: Via subscribed chain, run ID filter
    ID->>Response: Register before-commit action
    ID->>Writer: Via chain, pass decorated exchange
    Writer->>Route: Wrap remaining chain
    Route->>Route: Strip path and build URL
    Route->>Orders: Send request
    Orders-->>Route: Return status and headers with a body stream
    Route->>Response: Set status and copy headers
    Route-->>Writer: Downstream chain completes
    Writer->>Response: Write proxied body from upstream connection
    Response->>Action: Execute registered action during commit
    Action->>Response: Set gateway request ID
    Response->>Response: Apply status and headers before sending body
```
1. The **WebFlux dispatcher** asks its handler mappings for a handler. **Route mapping** matches `/api/orders/A-1042`, stores the selected route, and returns `FilteringWebHandler`.
2. WebFlux invokes **Filter handler** through a handler adapter. The handler obtains the sorted combination of global and route filters and returns the deferred chain. Lower order values enter earlier.
3. On subscription, the chain invokes **ID filter** before the rewrite in this example. Some intervening filters are omitted from the diagram.
4. **ID filter** registers the action on the shared response and passes the decorated exchange down the chain.
5. **NettyWriteResponseFilter** wraps the remaining chain so it can write the proxied response after the downstream work completes.
6. `StripPrefix` removes `/api`, `RouteToRequestUrlFilter` assembles the forwarding URL, and `NettyRoutingFilter` sends the decorated request to **Orders**.
7. `NettyRoutingFilter` sets the backend status and copies the response headers. It makes the upstream connection available to the writer without collecting the whole body.
8. When the downstream chain completes, **NettyWriteResponseFilter** streams the proxied body into the shared gateway response.
9. During commit, the **shared gateway response** executes the registered action before applying the headers. Neither `FilteringWebHandler` nor the ID filter's `filter` method is called again for that action.

The sorted list and the chain are different things. `FilteringWebHandler` combines and sorts global and route filters when it needs a combined list for a route. Its `DefaultGatewayFilterChain` tracks a position in that list. Calling `chain.filter(exchange)` returns deferred work that invokes the filter at the next position with the supplied exchange. Each step gets a chain positioned after itself. Spring does not mutate a shared current-position counter across requests.

In this example, `StripPrefixGatewayFilterFactory` replaces the request path and advances the chain. `RouteToRequestUrlFilter` uses the selected route URI and the rewritten request URI to construct the forwarding URL. It puts that URL in the exchange attributes under the key exposed as `ServerWebExchangeUtils.GATEWAY_REQUEST_URL_ATTR`. `NettyRoutingFilter` reads the URL and, for this `http` destination, issues the outbound request through Reactor Netty's `HttpClient`. The request is sent to `http://localhost:8081/orders/A-1042`.

The response is not a new trip through the filter list. Filters can compose response-side work around the `Mono` returned by the next link. `NettyWriteResponseFilter` runs early enough to wrap the routing work and writes the proxied body on the way out. For the response-header policy, `beforeCommit` ties the action to the response itself rather than relying on which filter's completion runs first.

This distinction explains why an order number is not a universal “run last” switch. An earlier filter enters first but can finish after an inner filter. A callback registered with `beforeCommit` runs at a response lifecycle boundary, not simply at a numbered slot on the way out.

Reactor Netty uses event-loop threads, which service ready network operations for many connections instead of dedicating one thread to each in-flight request. The chain can yield while waiting for the backend and resume when network work is ready. A filter cannot assume it owns a thread for the entire exchange. Blocking a thread that is running an event loop prevents it from servicing other connections while the filter waits.

### See It Yourself

Add this top-level `logging` setting to the gateway's `application.yml`. Use it locally so you can see route selection and the sorted filter list without leaving debug logging enabled in production.

```yaml
logging:
  level:
    org.springframework.cloud.gateway.handler.RoutePredicateHandlerMapping: DEBUG
    org.springframework.cloud.gateway.handler.FilteringWebHandler: DEBUG
```

With the gateway and order service running, send these two requests. Use the order service's request log or a breakpoint to inspect its incoming path and header.

```bash
curl -i -H 'X-Request-Id: caller-picked' \
  http://localhost:8080/api/orders/A-1042

curl -i http://localhost:8080/orders/A-1042
```

For the first request, compare the response's `X-Request-Id` with the ID the order service received. Both should carry the generated value, not `caller-picked`, and the service should see `/orders/A-1042`. For the second request, the `orders` route does not match. With only the lesson configuration and no other handler for that path, expect a `404`, no order-service call, and no header from `RequestIdFilter`. To watch the response timing, set a breakpoint inside the callback passed to `beforeCommit`: it triggers when WebFlux commits the response, not when the gateway starts forwarding.

**Key points**
- Route loading creates configured filters; route matching selects them for a request.
- The chain orders global and route filters together and advances through deferred work.
- Routing reads a URL from exchange attributes; committing the response runs registered actions.
- Event-loop threads serve many connections, so blocking one delays unrelated requests.

## Keep the Chain Safe Under Load

Suppose the orders API accepts an optional `X-Order-View` header. Its only valid values are `summary` and `detail`. Rejecting invalid values at the gateway can spare the order service a network hop and the work of decoding the request. Unlike the support ID, that validation belongs only on order routes.

Put `OrderViewGatewayFilterFactory` under the gateway application's component scan so Spring registers it as a bean. The gateway looks up the factory by its gateway name, `OrderView`, derived by removing the `GatewayFilterFactory` suffix from the class name. The factory declares its configuration type through `super(Config.class)`. An empty `Config` is sufficient here; for named arguments, define the corresponding properties on the configuration type.

```java
package com.example.gateway;

import java.util.List;
import org.springframework.cloud.gateway.filter.GatewayFilter;
import org.springframework.cloud.gateway.filter.factory.AbstractGatewayFilterFactory;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

@Component
public final class OrderViewGatewayFilterFactory
        extends AbstractGatewayFilterFactory<OrderViewGatewayFilterFactory.Config> {

    private static final String HEADER = "X-Order-View";

    public OrderViewGatewayFilterFactory() {
        super(Config.class);
    }

    @Override
    public GatewayFilter apply(Config config) {
        return (exchange, chain) -> {
            List<String> values = exchange.getRequest().getHeaders().get(HEADER);
            boolean valid = values == null || (values.size() == 1
                    && ("summary".equals(values.getFirst())
                    || "detail".equals(values.getFirst())));

            if (valid) {
                return chain.filter(exchange);
            }

            exchange.getResponse().setStatusCode(HttpStatus.BAD_REQUEST);
            // Complete here so the routing filters never receive this request.
            return exchange.getResponse().setComplete();
        };
    }

    public static final class Config {
    }
}
```

Replace the route's `filters` list with this fragment in `application.yml`. Every request on this route still gets the global ID. Only the orders route gets the header rule, and it runs before `StripPrefix` in this configuration.

```yaml
filters:
  - name: OrderView
  - StripPrefix=1
```

```mermaid
flowchart TD
    ID["RequestIdFilter"] --> Check["OrderView"]
    Check -->|Absent or one valid value| Rewrite["StripPrefix"]
    Rewrite --> Orders["Order service"]
    Check -->|Invalid or repeated| Bad["Gateway 400"]
    Orders --> Commit["Commit with request ID"]
    Bad --> Commit
```
1. **RequestIdFilter** prepares the forwarded ID and the response action before order-specific checks run.
2. **OrderView** accepts a missing header or a single value of `summary` or `detail`.
3. On **Absent or one valid value**, **StripPrefix** rewrites the path and **Order service** receives the forwarded exchange.
4. On **Invalid or repeated**, **Gateway 400** completes locally. The filter does not call `chain.filter`, so neither the rewrite nor routing runs.
5. Both paths reach **Commit with request ID** when their responses commit. A customer can quote the ID from a gateway-generated `400` even though there is no order-service log for that request.

A tempting mistake is to set the `400` and still continue. The following class compiles but is intentionally not registered as a bean or attached to a route.

```java
package com.example.gateway;

import org.springframework.cloud.gateway.filter.GatewayFilter;
import org.springframework.cloud.gateway.filter.GatewayFilterChain;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ServerWebExchange;
import reactor.core.publisher.Mono;

public final class IncorrectRejectionFilter implements GatewayFilter {

    @Override
    public Mono<Void> filter(ServerWebExchange exchange, GatewayFilterChain chain) {
        exchange.getResponse().setStatusCode(HttpStatus.BAD_REQUEST);
        // Wrong: the chain still has permission to route the request.
        return chain.filter(exchange);
    }
}
```

Setting a status does not stop the chain. A later routing step can make the backend call and set the backend's response status before commit. Even if the client ultimately sees an error, the backend may already have performed work. The corresponding response-side mistake is to put header changes in `chain.filter(exchange).then(...)`: successful completion can arrive after headers have gone out. Use `setComplete()` without continuation for a local rejection and a registered `beforeCommit` action for a response header.

Exercise the rejection path with one bad value and with two otherwise valid values. Do not stop at observing the client status: confirm that the order service received neither request. A client assertion alone does not prove that the gateway short-circuited.

```bash
curl -i -H 'X-Order-View: expanded' \
  http://localhost:8080/api/orders/A-1042

curl -i -H 'X-Order-View: summary' -H 'X-Order-View: detail' \
  http://localhost:8080/api/orders/A-1042
```

Keep routine filter work bounded. A synchronous database lookup in a global filter makes every route wait for that database and can block an event-loop thread. Even an asynchronous lookup adds an upstream dependency and consumes capacity while it is in flight. Do not add one just to validate an enum-like header. If a gateway policy truly needs a remote decision, use a nonblocking client, define how long to wait, and decide what response to send when that dependency is unavailable.

Avoid reading bodies for rules that need only the path or headers. A request body is a stream of buffers, not a string you can read repeatedly for free. A filter that consumes it without providing a replacement may leave nothing for the backend. A filter that aggregates it holds memory per in-flight request. The cost multiplies during concurrent uploads, precisely when you want the gateway to keep forwarding data without buffering entire requests.

**Key points**
- Setting a response status does not short-circuit; completing without advancing the chain does.
- Assert that rejected requests never reach the backend, not just that clients see `400`.
- Keep hot-path rules local and avoid blocking calls or unnecessary body aggregation.

## What Gateway Filters Are NOT

```mermaid
flowchart TD
    Rule["New rule"] --> Question{"What does it decide?"}
    Question -->|Which route matches| Predicate["Route predicates"]
    Question -->|Matched-route HTTP handling| Filter["Gateway filter"]
    Question -->|Business state| Service["Order service"]
    Question -->|Access before handler dispatch| Security["Security web filter"]
```
1. **New rule** is a requirement you need to place in the system.
2. **What does it decide?** separates the rule by responsibility rather than by which HTTP fields it happens to read.
3. **Route predicates** test the incoming exchange. The gateway selects a matching route, whose URI specifies the configured destination.
4. **Matched-route HTTP handling** belongs in a **Gateway filter** when it changes or ends a matched exchange.
5. **Business state** belongs in **Order service**, where the authoritative data and business rules live.
6. **Access before handler dispatch** belongs in a **Security web filter** when WebFlux security must make that decision before the gateway handler runs.

### Not a Route Selector

If order reads should go to one backend and writes to another, use route predicates that distinguish HTTP methods. A filter that returns `400` on a selected route does not mean “this was the wrong route; try the next one.” Use `OrderView` when the order route is correct and the request violates its header contract.

### Not the Owner of Order Rules

A gateway can recognize that `expanded` is not an allowed view. It should not query order storage to decide whether `A-1042` can be cancelled. The order service knows the order's current state and can check it as part of changing that state. A gateway's earlier lookup might be stale by the time the service acts, and internal callers may reach the service without using that gateway.

### Not a WebFlux Web Filter

A `WebFilter` is part of the WebFlux processing chain around handler dispatch. A `GlobalFilter` is part of the gateway handler for matched routes. If a support ID must also appear on unmatched URLs or on responses produced by an earlier Spring Security filter, the gateway implementation here is too late. Put that ID policy in a `WebFilter` that runs before the component that can end the exchange, and keep one owner for the header.

**Key points**
- Use predicates to choose routes and filters to process exchanges on selected routes.
- Keep business decisions with the service that owns the state.
- Use the WebFlux filter layer for requirements that must run before route selection.

## Putting It All Together

The finished gateway preserves the public URL, tells the order service which request it is handling, and rejects invalid view headers without involving that service. Notice which outcomes are guaranteed by this particular placement: an order route that reaches `RequestIdFilter` can carry its ID on success and on a local rejection; an unmatched URL does not.

```mermaid
flowchart LR
    Public["Public URL"] --> Match["Orders route match"]
    Match -->|No| Missing["No gateway filter"]
    Match -->|Yes| ID["Assign request ID"]
    ID --> View{"Valid order view?"}
    View -->|Yes| Forward["Rewrite and forward"]
    View -->|No| Reject["Complete with 400"]
    Forward --> Reply["Reply with request ID"]
    Reject --> Reply
```
1. **Public URL** is the path the client uses, such as `/api/orders/A-1042`.
2. **Orders route match** checks the original path. A **No** result reaches **No gateway filter** for this configuration; the request does not enter the matched-route chain.
3. On **Yes**, **Assign request ID** replaces the caller's header and registers the response action.
4. **Valid order view?** checks that the optional header is missing or contains exactly one allowed value.
5. On **Yes**, **Rewrite and forward** removes `/api` and calls the order service with the gateway ID.
6. On **No**, **Complete with 400** finishes the exchange without a backend connection for that request.
7. **Reply with request ID** uses the same before-commit policy on both matched paths.

Before shipping a new filter, walk through one accepted request, one local rejection, one unmatched path, and one backend error. For the backend error, use an order service response that has an error status and verify that the gateway preserves the status and sets its own support ID. Separately check a connection failure: there is no backend response to preserve, and whether the client receives a header depends on whether the gateway can still commit an error response after the callback was registered.

Run two accepted requests side by side and confirm that each returned ID matches its own backend log. That checks the property the customer actually relies on, not just the presence of a header. Then decide whether you also need IDs on requests that never reach a matched route. If you do, change where the policy runs rather than giving a `GlobalFilter` a more extreme order number.

**Key points**
- Keep path rewriting and route-specific validation on the order route.
- Verify the path, the ID on both sides, and the absence of a backend call on rejection.
- Place each rule at the earliest layer that has the data it needs and covers the outcomes you promise.
