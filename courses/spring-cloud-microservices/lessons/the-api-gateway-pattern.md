# The API Gateway Pattern

The orders page at Cedar Shop calls `orders.cedar.example` to load a purchase and `catalog.cedar.example` to display product names. The browser knows two public addresses, and the frontend team has to change its configuration when either service moves.

Now the mobile app needs the same data. It ships with both addresses baked in. The orders team can move its service in an afternoon, but it cannot make customers update their phones that afternoon.

Give both clients one public address: `api.cedar.example`. Requests for `/api/orders/42` go to Orders, and requests for `/api/catalog/products/9` go to Catalog. The clients still make two requests, but they no longer know where either service runs.

There is a cost: every public API call now passes through another process. If that process runs out of connections or has no healthy replicas, both features can fail even when Orders and Catalog are healthy. The design trades client knowledge of the deployment for a shared component you have to operate.

**An API gateway is a reverse proxy that presents a public API to clients, forwards requests to the backend services that own those operations, and applies shared rules at the boundary.**

## The Boundary You Own

A *reverse proxy* accepts requests addressed to itself and makes requests to servers on the caller's behalf. The *boundary* here is where the client-facing API meets services on a private network. A *route* is a rule that says which requests to forward and where to send them. At Cedar Shop, the path prefix selects the service; the gateway does not look up order `42` to decide where it lives.

```mermaid
flowchart LR
    Client["Client"] --> Public["Public API"]
    Public --> Gateway["Gateway"]
    Gateway --> Orders["Orders"]
    Gateway --> Catalog["Catalog"]
```

1. `Client` sends a request to `Public API`, using a stable host and a documented path.
2. `Public API` is the address and contract, not another application in the diagram. The request arrives at `Gateway`, the process that implements that boundary.
3. `Gateway` sends an orders request to `Orders`, which owns order data and decides how to handle the operation.
4. `Gateway` sends a catalog request to `Catalog` instead when the path identifies that API. The two arrows represent alternative destinations, not two calls for one request.

The public contract includes paths, methods, response formats, and behavior clients rely on. Moving Orders from one internal address to another need not change that contract. Changing the meaning of `GET /api/orders/42` does. A gateway gives you a place to hide deployment changes; it does not make breaking API changes safe.

The gateway owns decisions that can be made without business data: whether there is a matching public route, where to send it, and which shared boundary rules apply. Orders owns decisions such as whether order `42` exists and whether the caller can see it. That division matters because Orders may eventually serve a support tool or another service that never goes through this gateway.

A gateway is useful when several independently deployed services need to appear as one API. If you have a single application and only need HTTPS termination and traffic distribution, an existing ingress or managed proxy may already do the job. *HTTPS termination* is where an encrypted client connection is decrypted. Add a separate gateway only if it owns a boundary or policy your existing component cannot handle adequately.

**Key points**
- The public API is a client contract, not a map of internal deployments.
- A route selects a destination; the destination owns the business operation.
- A shared gateway reduces client coupling and introduces a shared failure point.

## Build the Smallest Gateway

Cedar Shop uses **Spring Cloud Gateway Server WebFlux**, the reactive gateway that runs on Spring WebFlux. *Reactive* here means network operations can wait for data without occupying one thread per request. Use the gateway starter in a separate application from the downstream services. Do not add the MVC server starter to this gateway just because Orders uses MVC.

In a Maven project using the Spring Boot `4.2.0` parent and Java `25`, put these sections in `pom.xml`. The Spring Cloud *bill of materials*, or BOM, supplies compatible dependency versions. The application also needs the Spring Boot Maven plugin if you want Maven to package an executable JAR or run the application with `spring-boot:run`.

```xml
<dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>org.springframework.cloud</groupId>
            <artifactId>spring-cloud-dependencies</artifactId>
            <version>2026.0.0</version>
            <type>pom</type>
            <scope>import</scope>
        </dependency>
    </dependencies>
</dependencyManagement>

<dependencies>
    <dependency>
        <groupId>org.springframework.cloud</groupId>
        <artifactId>spring-cloud-starter-gateway-server-webflux</artifactId>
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
```

The Java entry point needs no controller. A *controller* implements an HTTP operation; this process forwards existing operations rather than implementing them.

```java
package com.example.gateway;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class StoreGatewayApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(StoreGatewayApplication.class, arguments);
    }
}
```

Give the services fixed local addresses so you can observe routing without introducing service discovery. A *predicate* is a test that must pass for a route to apply. A *filter* does work before or after forwarding. Here `Path` tests the path and `StripPrefix` removes path segments before the downstream request is made.

```yaml
# Gateway application.yml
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
                - "Path=/api/orders,/api/orders/**"
              filters:
                - "StripPrefix=1" # Remove /api, not /api/orders.
            - id: catalog
              uri: http://localhost:8082
              predicates:
                - "Path=/api/catalog,/api/catalog/**"
              filters:
                - "StripPrefix=1"
```

```mermaid
flowchart LR
    Public["Incoming GET (for example, /api/orders/42)"] --> Match{"Evaluate route predicates in order"}
    Match -->|"Orders route matches"| Strip["StripPrefix=1"]
    Strip --> Target["GET http://localhost:8081/orders/42 (for this example)"]
    Match -->|"No route matches"| Miss["404 if no other handler claims the request"]
```

1. `GET /api/orders/42` is the request the client sends to port `8080`.
2. `Path` checks the original path against the configured route patterns. This request matches the `orders` route.
3. `StripPrefix` runs for the selected route and removes the first segment, `/api`. It does not remove `orders`.
4. `GET localhost:8081/orders/42` is the resulting downstream request. The method stays `GET`, and the destination comes from the configured route URI.
5. `No matching route` is the alternative when no route predicate matches. In this application, which has no handler for that path, the gateway returns `404` without contacting a service.

To run the example, create a separate Spring Boot `4.2.0` project with `spring-boot-starter-webmvc` for Orders. Its controller returns a sample order so you can inspect the path variable that arrived. It is a local stand-in, not a database-backed implementation.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(OrdersApplication.class, arguments);
    }
}

@RestController
class OrderController {

    @GetMapping("/orders/{orderId}")
    OrderView getOrder(@PathVariable("orderId") long orderId) {
        return new OrderView(orderId, "CONFIRMED");
    }

    record OrderView(long orderId, String status) {
    }
}
```

```yaml
# Orders application.yml
server:
  port: 8081
```

Start Orders and the gateway from their respective projects, for example with `mvn spring-boot:run`. Leave Catalog stopped for this exercise: the fixed URI is a routing destination, not a startup dependency or a health check.

```bash
curl -i http://localhost:8081/orders/42
curl -i http://localhost:8080/api/orders/42
curl -i http://localhost:8080/api/unknown
```

The first two calls should return `200` with the same order data: an `orderId` of `42` and a `status` of `CONFIRMED`. The third should return `404`. Test both addresses when diagnosing a problem. A successful direct call proves Orders can handle its internal path; only the public call checks the gateway's match, rewrite, and forwarding together.

**Key points**
- The WebFlux gateway can forward traffic without application controllers.
- Match the public path first, then rewrite it for the selected service.
- Test the public and internal paths separately to locate routing failures.

## Under the Hood

In the configuration, `id: orders` starts as data. `GatewayProperties` binds the route entries to `RouteDefinition` objects. Each definition records the route ID, destination URI, and predicate and filter definitions. It does not contain an open connection to Orders.

`PropertiesRouteDefinitionLocator` exposes those definitions to `RouteDefinitionRouteLocator`. The latter turns a definition into a runtime `Route`. To do that, it resolves the configured names to factories: `Path` selects `PathRoutePredicateFactory`, and `StripPrefix` selects `StripPrefixGatewayFilterFactory`. The predicate factory turns the configured path patterns into a test. The filter factory uses the configured segment count to create a filter. This work belongs to route loading, not to every request.

`CachingRouteLocator` caches the runtime routes. When the gateway loads or refreshes the cache, it collects the routes in order. An incoming request evaluates cached predicates; it does not rebind `application.yml` or rebuild path patterns every time. A valid route still says nothing about whether the destination is reachable.

On a request, WebFlux represents the inbound request and response as a `ServerWebExchange`. The exchange also carries a map of attributes. Think of these as notes that components handling this request can share without sending them to the client or downstream service. The selected route and the outbound URI are two such notes.

```mermaid
sequenceDiagram
    participant Client
    participant Web as DispatcherHandler
    participant Map as RoutePredicateHandlerMapping
    participant Chain as FilteringWebHandler
    participant Write as NettyWriteResponseFilter
    participant Strip as StripPrefix
    participant Url as RouteToRequestUrlFilter
    participant Route as NettyRoutingFilter
    participant Svc as Orders
    Client->>Web: GET /api/orders/42 via WebFlux
    Web->>Map: Find a handler
    Map->>Map: Match orders and set GATEWAY_ROUTE_ATTR
    Map-->>Web: Return FilteringWebHandler
    Web->>Chain: Invoke through the handler adapter
    Chain->>Write: Enter ordered filter chain
    Write->>Strip: Delegate to the remaining chain
    Strip->>Url: Pass exchange with path /orders/42
    Url->>Route: Set GATEWAY_REQUEST_URL_ATTR and continue
    Route->>Svc: GET /orders/42
    Svc-->>Route: Upstream status and headers, body can stream
    Route-->>Write: Delegated chain completes with upstream response available
    Write-->>Client: Stream body through the server response
```

1. `DispatcherHandler` consults handler mappings for the exchange. `RoutePredicateHandlerMapping` is the gateway's mapping: it tests the incoming path against the cached routes.
2. `RoutePredicateHandlerMapping` takes the first matching route in route order, stores it in the exchange under `ServerWebExchangeUtils.GATEWAY_ROUTE_ATTR`, and returns `FilteringWebHandler` as the handler. If no route matches, it supplies no handler.
3. `DispatcherHandler` invokes `FilteringWebHandler` through WebFlux's handler adapter. The exchange still represents the client's request and response, now with a selected route attached.
4. `FilteringWebHandler` uses a combined, ordered chain of global filters and filters configured on the route. `StripPrefix` runs in that chain and passes along a mutated exchange with `/orders/42` as the request path. It does not mutate the cached route or the original request object.
5. `StripPrefix` delegates to the rest of the chain. `RouteToRequestUrlFilter` combines the route destination with the rewritten request path, stores the result under `ServerWebExchangeUtils.GATEWAY_REQUEST_URL_ATTR`, and delegates to the remaining filters.
6. `NettyRoutingFilter` reads the outbound URI and uses Reactor Netty's `HttpClient` to send `GET /orders/42` to `Orders`. It makes an upstream HTTP request; it does not redirect the browser to port `8081`.
7. `Orders` sends its status, headers, and body back to the gateway. `NettyRoutingFilter` makes the upstream response available to the rest of the chain. The upstream body can be transferred as data arrives rather than assembled into a Java order object.
8. `NettyWriteResponseFilter` writes the response body to the client on the return side of the filter chain. The last arrow shows response completion on the WebFlux side, not a second call to a method on `DispatcherHandler`. The client sees a response from the public address.

The chain separates work that happens before the downstream request from work that happens as the response returns. An earlier filter can arrange to run code when the remainder of the chain completes. That is how the response writer can enter the chain before the routing filter but still write the body after the routing filter receives the upstream response. Filter order therefore matters in both directions.

Reactor Netty uses an *event loop*, a thread that handles network events for many connections. Reading a socket that has no data yet does not require the loop to wait on that socket. The loop can handle other connections and resume processing when data is ready. It does not guarantee a dedicated thread for each request, nor does it make arbitrary Java code nonblocking. A blocking database call inside a gateway filter can occupy a thread that unrelated requests need.

Streaming keeps the gateway from having to hold the entire response body in memory for ordinary forwarding. It does not eliminate resource use. A slow transfer keeps network resources occupied longer; a filter that collects a whole body before forwarding changes the memory cost. For a gateway whose job is to move bytes, inspecting headers is often much cheaper than parsing every response.

### See It Yourself

Add these log levels to the gateway's `application.yml` for a local run. Send one request to `/api/orders/42` and one to `/api/unknown`. Look for route-match and filter-chain messages for the first request. The second should not enter the route's filter chain.

```yaml
logging:
  level:
    org.springframework.cloud.gateway.handler.RoutePredicateHandlerMapping: TRACE
    org.springframework.cloud.gateway.handler.FilteringWebHandler: DEBUG
```

For a debugger check, set a breakpoint in `NettyRoutingFilter.filter`. Inspect `GATEWAY_ROUTE_ATTR` and `GATEWAY_REQUEST_URL_ATTR` on the exchange. The route ID should be `orders`, and the outbound URI should be `http://localhost:8081/orders/42`. This is where the public path, route predicate, and prefix rewrite become a concrete network destination. Remove the extra logging after the exercise; diagnostic volume rises with request volume.

**Key points**
- Route loading converts definitions into cached runtime routes and filters.
- Request matching selects a route before that route can rewrite the path.
- Exchange attributes carry routing decisions between components.
- Nonblocking I/O does not make blocking filter code safe.

## Budget for Failure at the Edge

Under load, a slow dependency is often more disruptive than one that immediately refuses connections. If Orders takes seconds to answer, requests already sent to Orders remain outstanding while new requests arrive. Each outstanding request occupies resources: client and upstream connections or streams, buffers, and gateway bookkeeping. A healthy Catalog still shares some gateway resources with that growing workload.

A *connection limit* caps how many connections a pool can open; a *pending acquisition* is a request waiting to borrow one. Neither is a business quota. If you cap connections but allow callers to wait too long for one, the queue becomes another source of latency. If you leave all waits effectively unbounded at this layer, the caller may give up before the gateway stops doing work.

```mermaid
flowchart TD
    Request["Orders request"] --> Start["Start forwarding and the configured gateway response timer"]
    Start --> Capacity{"Upstream capacity available?"}
    Capacity -->|Yes| Send["Connect if needed and send request"]
    Capacity -->|No| Wait["Wait to acquire capacity if the pool permits"]
    Wait -->|Capacity acquired| Send
    Wait -->|Acquisition fails| Failure["Gateway reports failure"]
    Capacity -->|Response timer expires| Failure
    Wait -->|Response timer expires| Failure
    Send -->|Response timer expires or forwarding fails| Failure
    Send -->|Upstream response starts in time| Return["Forward upstream response"]
```

1. The gateway starts forwarding the Orders request. If a gateway response timeout is configured, its timer starts before the HTTP client acquires a connection or stream.
2. If capacity is available, the client uses an existing connection or establishes a new one, then sends the request.
3. If capacity is unavailable, the pool can reject the acquisition or queue it. A configured acquisition timeout limits that wait; the gateway response timer can expire first.
4. If the upstream response starts before the timeout, the gateway forwards it, whether it indicates business success or failure. The gateway response timeout does not cover delivery of the entire body.
5. If acquisition, connection setup, or forwarding fails, or the gateway response timer expires, the gateway reports failure. That does not prove Orders stopped processing or rolled back any work.

Configure explicit network timeouts. In this example, the *connect timeout* bounds the time allowed to establish a new connection. The gateway's *response timeout* bounds waiting for the upstream response to start on this forwarding path. The limits overlap: the gateway response timer runs during connection acquisition and new connection setup as well as while waiting for upstream response headers. It does not cover earlier gateway work or delivery of the streamed body.

```yaml
# Wrong: no deliberate gateway timeout budget.
spring:
  cloud:
    gateway:
      server:
        webflux:
          httpclient: {} # No explicit connect or response timeout here.
```

```yaml
# Better: start with explicit values, then measure them under load.
spring:
  cloud:
    gateway:
      server:
        webflux:
          httpclient:
            connect-timeout: 300 # Milliseconds.
            response-timeout: 1200ms
```

Merge the `httpclient` settings next to `routes` in the gateway's existing configuration. The values are examples, not recommendations for every API. Leave room for a public failure response to reach the client before its own deadline. If you use a bounded connection pool, budget the acquisition wait separately. Watch pending acquisitions and test with a slow Orders instance rather than extrapolating from the fast local controller.

Do not add automatic retries merely because a timeout is possible. A timed-out `POST /api/orders` may already have created an order. Sending it again can create a second one unless the service can recognize the repeat and return the original outcome. Retries also increase downstream work just when the destination has less capacity to spare. Start with no gateway retries. Where you can safely repeat a request, decide which layer owns the retry and count all attempts against the caller's budget.

Check the route boundary with a negative test. A *catch-all* path matches requests regardless of which public API was intended. In a small prototype, it is tempting to use one route while waiting for a second service. In production, it can forward paths you never meant to publish.

```yaml
# Wrong: this is not a list of public APIs.
spring:
  cloud:
    gateway:
      server:
        webflux:
          routes:
            - id: all-to-orders
              uri: http://localhost:8081
              predicates:
                - "Path=/**" # Also forwards /internal/reconcile.
```

```yaml
# Better: forward only the public orders path family.
spring:
  cloud:
    gateway:
      server:
        webflux:
          routes:
            - id: orders
              uri: http://localhost:8081
              predicates:
                - "Path=/api/orders,/api/orders/**" # Not /internal/**.
              filters:
                - "StripPrefix=1"
```

The better version assumes that `/orders` and its descendants are intended for public use. If Orders later adds `/orders/internal/reconcile`, that assumption no longer holds. Keep private operations outside the forwarded path family, or narrow the route. Then test both a public path and a private one. This check is about reachability; it is not a substitute for authorization.

Expose only the gateway to public traffic, run more than one gateway replica, and keep routing configuration consistent during rollouts. Measure request count, latency, and failures by route ID. Count unmatched requests separately, since they have no route ID. If only Orders slows down, investigate its upstream path; if all routes slow down together, inspect gateway CPU, event loops, and connection pressure before assuming all services failed at once.

**Key points**
- Bound waiting for connections and responses; they consume different parts of the request budget.
- A gateway timeout does not tell you whether an upstream write took effect.
- Use explicit public route families and test paths that must not be forwarded.
- Compare per-route failures with shared gateway resource pressure.

## What an API Gateway Is NOT

```mermaid
flowchart TD
    Gateway["Gateway"] -->|Routes public traffic| Service["Service"]
    Service -->|Owns business decisions| Permission["Order access decision"]
    Service -->|Executes work| Workflow["Checkout workflow"]
    Internal["Internal caller"] -->|Uses private address| Service
```

1. `Gateway` sends public traffic to `Service`. That arrow represents routing, not a transfer of business ownership.
2. `Service` owns the `Order access decision` because it knows who owns the order and what access rules apply.
3. `Service` executes the `Checkout workflow` or delegates it to an application designed to coordinate that work. The gateway does not decide when checkout succeeds.
4. `Internal caller` can contact `Service` over a private address where the deployment permits it. That path still needs its own identity and access controls.

### Not the Authority on Who Owns an Order

*Authentication* establishes who is making the request. *Authorization* decides what that identity may do. A gateway can reject an unauthenticated public request or enforce a coarse rule, such as requiring permission to use the orders API. Whether a customer can read order `42` depends on the order record and who owns it. Keep that decision with Orders.

Do not treat a client-supplied identity header as proof of identity. A string such as `X-User-Id` is only a claim unless it comes through an explicitly trusted mechanism. The downstream service must be able to trust the identity information it receives, including on paths that do not traverse the gateway.

### Not a Checkout Coordinator

A *workflow* is a sequence of business steps whose outcomes affect what happens next. Checkout might reserve stock, charge the customer, and confirm the order. If payment succeeds but confirmation fails, the system must decide what state to record and whether to retry or compensate. That decision needs durable business state, not a filter on a public request.

A public endpoint may also need to *aggregate* data, meaning that it calls several services and combines their results. If Cedar Shop needs a single screen-specific response, it can route to an application endpoint built for that purpose. The endpoint can define whether missing catalog data is acceptable and how much time to spend on each dependency. A path rewrite alone answers none of those questions.

### Not the Default Path for Service-to-Service Calls

*Service discovery* gives callers a way to find instances of a service without hard-coding their individual addresses. An internal caller can use a private service address supplied by the platform. It does not need the public gateway to make the target discoverable.

Sending every internal request through the public gateway adds a hop and makes private work depend on the capacity and uptime of the public edge. Use a separate internal gateway only when you need an explicit internal boundary, such as controlling traffic between networks. Do not route Orders-to-Catalog calls through the public gateway just because that gateway already exists.

**Key points**
- The gateway can enforce boundary rules; Orders authorizes access to a specific order.
- Put business workflows and purposeful aggregation in application code that owns their outcomes.
- Private service calls need routing and trust, not necessarily the public gateway.

## Putting It All Together

Start with the client request: Cedar Shop needs `GET /api/orders/42` to keep working even if Orders moves. Publish that path as part of the public contract. Route it to Orders, rewrite it to `/orders/42`, and let Orders decide what the caller is allowed to see. The gateway owns the translation between the public and private addresses, not the meaning of the request.

```mermaid
flowchart LR
    Contract["Public contract"] --> Route["Explicit route"]
    Route --> Service["Service behavior"]
    Service --> Check["Boundary checks"]
    Check --> Rollout["Gateway rollout"]
```

1. `Public contract` records the path, HTTP method, and expected behavior clients can rely on.
2. `Explicit route` maps that public path family to Orders and removes only the prefix the service does not expect.
3. `Service behavior` supplies the actual order response and enforces the rules for reading the order.
4. `Boundary checks` verify the public success path, an unmatched path, and behavior when Orders cannot respond in time. They also verify that a private operation is not exposed.
5. `Gateway rollout` deploys the tested route configuration to gateway replicas. The software can now move Orders internally without asking clients to change their URLs.

For a local acceptance check, verify status codes separately from response bodies. The unavailable-route check below tests the routing table, not a stopped upstream. For an upstream failure check, keep the route configured, stop Orders, and repeat the first request. Compare what the gateway logs with what the client sees; the route still matches even though forwarding cannot succeed.

```bash
# Expected with Orders running: 200.
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
  http://localhost:8080/api/orders/42

# Expected: 404, because the gateway has no route for this path.
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
  http://localhost:8080/internal/reconcile
```

Before moving real traffic, send representative load while Orders is slow. The question is not just whether Orders requests fail within a useful time. It is whether healthy catalog requests still complete and whether the gateway recovers once Orders gets faster. That test reveals a cost the route diagram alone cannot show: public APIs with separate owners can still share a failure point.

The finished design is small on purpose. The client knows one public API. The gateway knows which private service owns each public path. Orders knows what an order is. Keep those three responsibilities separate, and you can change deployment, routing policy, and business logic without turning each change into a coordinated release.

**Key points**
- Start with a stable client contract, not with a list of internal hosts.
- Test successful routing, rejected paths, and matched routes with failing destinations.
- Treat gateway capacity and routing configuration as part of the public API's reliability.
