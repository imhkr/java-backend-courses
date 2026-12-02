# Spring Cloud Gateway Routes

The storefront calls `GET /api/catalog/products/sku-42` to show a product and `POST /api/orders` to place an order. The catalog and order services run separately. Neither service needs to know the other exists, but the browser needs to know where to send each request.

At first, the browser calls both services directly. That ships two backend addresses in the frontend build. When the catalog team moves its service, a change that should be invisible to customers now requires a storefront release.

Put an API gateway, an HTTP entry point that forwards requests to backend services, in front of both. The browser now calls one host. The gateway sends catalog traffic to the catalog service and order traffic to the order service. Moving the catalog service changes the gateway’s destination, not the browser’s URL.

The hard part is deciding what the gateway accepts. Does `GET /api/orders` belong there? Does the catalog service receive `/api/catalog/products/sku-42` or `/products/sku-42`? What happens if two rules both match? Answer those questions before deploying the gateway, because its answers become part of the storefront’s public contract.

**A gateway route is a named rule that matches an incoming request, specifies where to forward it, and can change the request or response along the way.**

## Match the Public Request

A route has four parts worth reading together: an ID, an order, a destination URI, and the rules that govern forwarding. The **ID** is the name you use to identify the route. The **order** determines which route gets considered first when rules overlap. The **destination URI** says where the gateway sends the request. Two kinds of rules fill in the rest: a **predicate** answers whether the route matches, and a **filter** acts after a route has been selected.

Start with requests a client can actually make. This storefront needs one catalog read and one order write. The catalog service exposes `/products/{sku}`, and the order service exposes `/orders`. The public `/api` prefix belongs to the gateway, not to either backend.

```mermaid
flowchart TD
    Storefront["Storefront"] --> Gateway["Gateway"]
    Gateway --> CatalogRule["Catalog rule: GET catalog product"]
    Gateway --> OrdersRule["Orders rule: POST orders"]
    Gateway --> NoRoute["No matching route"]
    CatalogRule --> Catalog["Catalog: /products/sku-42"]
    OrdersRule --> Orders["Orders: /orders"]
```

1. **Storefront** sends either `GET /api/catalog/products/sku-42` or `POST /api/orders` to **Gateway** on the same public host.
2. **Gateway** selects **Catalog rule** when both the catalog path and the `GET` method match. The rule removes `/api/catalog` before forwarding to **Catalog**, which receives `/products/sku-42`.
3. **Gateway** selects **Orders rule** when both the order path and the `POST` method match. The rule removes `/api` before forwarding to **Orders**, which receives `/orders` with the original method and body.
4. **Gateway** reaches **No matching route** when neither rule matches. With no other handler for that request, the gateway returns `404` without contacting either service.

The arrows from **Gateway** are alternatives, not a broadcast. Spring Cloud Gateway combines the predicates on a route with logical AND. `Path=/api/orders` and `Method=POST` mean “this path and this method.” A method mismatch does not itself produce `405 Method Not Allowed`: it makes this route ineligible, and the gateway can still consider other routes. Decide whether your public contract needs an explicit `405`; don’t assume the predicate supplies one.

Match the smallest public surface you intend to support. A route for `/api/catalog/**` would forward future paths under that prefix without any change to the gateway. That can be convenient when a team intentionally owns a whole namespace. It is a poor default when you mean to publish a single endpoint. A one-segment variable such as `{sku}` expresses the narrower contract; it does not validate the SKU’s contents.

This lesson uses Spring Cloud Gateway **Server WebFlux**, the reactive gateway variant. Reactive request processing represents work that may finish later without keeping a request thread blocked waiting for it. There is also a Server Web MVC variant; its configuration and request-processing classes are not interchangeable with the ones here. Pick one variant for the application.

**Key points**
- Match on the public path and method before changing the path.
- Predicates on one route must all match; filters act on the selected route.
- A request selects one route, not every route that matches.
- A narrow path avoids publishing backend endpoints by accident.

## Configure and Run Two Routes

Use three local processes so you can see which one responds. The gateway listens on `8080`, the catalog on `8081`, and the order service on `8082`. The two backends share a tiny demo application so there is only one backend build. They run as separate processes, and a startup property enables the appropriate controller in each. In a real storefront, the two services can be separate builds and deploy independently.

```mermaid
flowchart LR
    Curl["curl"] --> Gateway["Gateway :8080"]
    Gateway --> Check["Match path and method"]
    Check --> Strip["Strip public prefix"]
    Strip --> Forward["Forward to the selected route's destination"]
    Forward --> Catalog["Catalog :8081"]
    Forward --> Orders["Orders :8082"]
```

1. **curl** sends an HTTP request to **Gateway :8080**. It does not call a backend port directly.
2. **Gateway :8080** runs **Match path and method** against the incoming path. A successful match supplies both the destination and the filter configuration.
3. **Match path and method** passes the selected request to **Strip public prefix**. The selected route dictates how many leading path segments to remove.
4. **Forward to the selected route's destination** sends the rewritten catalog request to **Catalog :8081**, which returns product JSON.
5. For the order route, **Forward to the selected route's destination** sends the rewritten request to **Orders :8082**, which returns an acknowledgment with HTTP status `201`.

### Build the gateway

Use this `gateway/pom.xml`. A bill of materials, or **BOM**, supplies a compatible set of dependency versions without adding the dependencies themselves. The Spring Cloud BOM manages the version of the gateway starter; the Spring Boot parent manages Boot’s dependencies and build defaults.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>storefront-gateway</artifactId>
    <version>0.0.1-SNAPSHOT</version>

    <properties>
        <java.version>25</java.version>
        <spring-cloud.version>2026.0.0</spring-cloud.version>
    </properties>

    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.cloud</groupId>
                <artifactId>spring-cloud-dependencies</artifactId>
                <version>${spring-cloud.version}</version>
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
</project>
```

Place the entry point in `gateway/src/main/java/com/example/gateway/GatewayApplication.java`. There are no gateway controllers in this application: the route configuration supplies the forwarding rules.

```java
package com.example.gateway;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class GatewayApplication {

    public static void main(String[] args) {
        SpringApplication.run(GatewayApplication.class, args);
    }
}
```

Put the routes in `gateway/src/main/resources/application.yml`. `StripPrefix` counts leading path segments, not characters. Two segments remove `/api/catalog`; one removes `/api`. The route’s URI supplies a scheme, host, and port. Keep the path transformation in the filter rather than trying to express it as a path appended to the destination URI.

```yaml
server:
  port: 8080

spring:
  cloud:
    gateway:
      server:
        webflux:
          routes:
            - id: catalog-product
              order: 0
              uri: http://localhost:8081
              predicates:
                - Path=/api/catalog/products/{sku}
                - Method=GET
              filters:
                - StripPrefix=2 # Remove api and catalog.
            - id: create-order
              order: 10
              uri: http://localhost:8082
              predicates:
                - Path=/api/orders
                - Method=POST
              filters:
                - StripPrefix=1 # Keep orders in the downstream path.
```

The two current predicates don’t overlap, so swapping the order values would not change these requests. Explicit values make the priority visible when someone adds an overlapping route. Smaller numbers are considered first. The gateway does not infer priority from which path looks more specific.

### Give the backends something to answer

For `backends/pom.xml`, copy the gateway POM, change the project’s `artifactId` to `storefront-backends`, and replace its dependency with `org.springframework.boot:spring-boot-starter-webmvc`. Remove the Spring Cloud version property and `dependencyManagement` block; these demo backends don’t use Spring Cloud.

Save this as `backends/src/main/java/com/example/backends/BackendApplication.java`. Each response includes the backend’s view of the path, so a successful test shows where the request went and what path survived the filter.

```java
package com.example.backends;

import jakarta.servlet.http.HttpServletRequest;
import java.util.Map;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class BackendApplication {

    public static void main(String[] args) {
        SpringApplication.run(BackendApplication.class, args);
    }
}

@RestController
@ConditionalOnProperty(name = "demo.service", havingValue = "catalog")
class CatalogController {

    @GetMapping("/products/{sku}")
    Map<String, String> findProduct(
            @PathVariable("sku") String sku, HttpServletRequest request) {
        return Map.of(
                "service", "catalog",
                "sku", sku,
                "path", request.getRequestURI());
    }
}

@RestController
@ConditionalOnProperty(name = "demo.service", havingValue = "orders")
class OrdersController {

    @PostMapping("/orders")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, String> createOrder(
            @RequestBody OrderRequest order, HttpServletRequest request) {
        return Map.of(
                "service", "orders",
                "sku", order.sku(),
                "path", request.getRequestURI());
    }

    record OrderRequest(String sku) {
    }
}
```

The order controller echoes input and returns `201` so you can observe forwarding. It does not persist an order. Build from the directory containing `gateway` and `backends`, then run each `java -jar` command in a separate terminal from that same directory.

```bash
mvn -f gateway/pom.xml package
mvn -f backends/pom.xml package

java -jar backends/target/storefront-backends-0.0.1-SNAPSHOT.jar \
  --server.port=8081 --demo.service=catalog

java -jar backends/target/storefront-backends-0.0.1-SNAPSHOT.jar \
  --server.port=8082 --demo.service=orders

java -jar gateway/target/storefront-gateway-0.0.1-SNAPSHOT.jar
```

Send one request for each route and one that should match neither. Check the status lines and the `path` fields rather than the order of JSON properties.

```bash
curl -i http://localhost:8080/api/catalog/products/sku-42

curl -i -X POST http://localhost:8080/api/orders \
  -H 'Content-Type: application/json' \
  --data '{"sku":"sku-42"}'

curl -i http://localhost:8080/api/orders # GET does not match create-order.
```

The first request returns `200` with `"service":"catalog"` and `"path":"/products/sku-42"`. The second returns `201` with `"service":"orders"` and `"path":"/orders"`. The third returns `404` from the gateway. All three use the same public host and port. The client neither knows nor chooses the backend port.

**Key points**
- Use the Server WebFlux starter and the `spring.cloud.gateway.server.webflux` configuration namespace together.
- `StripPrefix` counts complete leading path segments.
- Test the backend’s observed path as well as the public response status.
- A successful gateway start does not prove that a destination is reachable.

## Under the Hood

Follow `GET /api/catalog/products/sku-42` from the `Path` line in `application.yml` to the bytes the catalog service receives. There are two distinct phases: turning configuration into executable routes, then using those routes on each request.

### From YAML to executable routes

Spring Boot binds the entries in `application.yml` into `GatewayProperties`, which holds a list of `RouteDefinition` objects. A `RouteDefinition` contains declarative data: an ID, URI, numeric order, and lists of predicate and filter definitions. At this point `StripPrefix=2` describes work; it is not yet a filter handling any request.

`PropertiesRouteDefinitionLocator` exposes those configured definitions. `RouteDefinitionRouteLocator` converts definitions into executable `Route` objects. It looks up each named factory, binds the arguments to the factory’s configuration, and asks the factory to create the predicate or filter. `PathRoutePredicateFactory` prepares the path patterns, `MethodRoutePredicateFactory` prepares the method match, and `StripPrefixGatewayFilterFactory` creates the filter that will remove the configured number of segments.

A `Route` carries its ID, URI, order, combined predicate, and filters. `CachingRouteLocator` sorts routes by order when it fills its cache and reuses the resulting sequence for request matching. Think of the cache as a prepared list of routes, not a lookup table keyed by URL. It can fill on demand when routes are first read or be rebuilt on a route refresh. In either case, the normal request path evaluates prepared predicates; it does not parse the YAML or rebuild path patterns for every request.

### From incoming request to outgoing request

In WebFlux, a `ServerWebExchange` represents one HTTP request and its response. It includes an attributes map, where gateway components can share request-specific state without turning that state into an HTTP header. A **handler mapping** finds the component that should handle the current request. The gateway’s handler mapping selects the route; a separate handler runs the filters.

```mermaid
sequenceDiagram
    participant Web as WebFlux
    participant Map as Mapping
    participant Cache as Routes
    participant Chain as Filters
    participant Cat as Catalog
    Web->>Map: Find handler for exchange
    Map->>Cache: Get ordered routes
    Cache-->>Map: Emit prepared routes
    Map->>Map: Test path and method
    Map-->>Web: Store route and return handler
    Web->>Chain: Handle exchange
    Chain->>Chain: Strip prefix and build URL
    Chain->>Cat: Send GET /products/sku-42
    Cat-->>Chain: Return status and body
    Chain-->>Web: Write downstream response
```

1. **WebFlux** uses `DispatcherHandler` to ask its handler mappings for a handler. **Mapping**, the gateway’s `RoutePredicateHandlerMapping`, receives the exchange and starts route lookup.
2. **Mapping** asks **Routes**, through the `RouteLocator` interface, for the routes to consider. This keeps route selection independent of where the route definitions came from.
3. **Routes** emits the prepared routes in order. On a warm cache, the gateway reuses the `Route` objects and their predicates rather than building them again.
4. **Mapping** tests the path and method on each candidate until it finds the first match. For this request, `catalog-product` matches. If it finds no match, this handler mapping provides no handler.
5. **Mapping** stores the selected `Route` in the exchange attribute named by `ServerWebExchangeUtils.GATEWAY_ROUTE_ATTR` and returns the `FilteringWebHandler` to **WebFlux**. The route is now chosen; later path changes do not restart the lookup.
6. **WebFlux** invokes **Filters**, starting at `FilteringWebHandler`. It combines applicable `GlobalFilter` instances, which participate across routes, with the selected route’s `GatewayFilter` instances. The resulting ordered chain controls which work runs before forwarding and which work runs as the response returns.
7. **Filters** runs the catalog route’s `StripPrefix` filter. It passes a mutated request to the rest of the chain, with the path changed from `/api/catalog/products/sku-42` to `/products/sku-42`. `RouteToRequestUrlFilter` uses the selected route URI and the request’s current path to build the outbound URL. It stores that URL under `ServerWebExchangeUtils.GATEWAY_REQUEST_URL_ATTR` so subsequent filters agree on the destination.
8. **Filters** reaches `NettyRoutingFilter`. For this `http` URL, it uses Reactor Netty’s `HttpClient` to send `GET /products/sku-42` to **Catalog** on port `8081`. This is a new HTTP request, not an invocation of a Java catalog method from the gateway.
9. **Catalog** responds with its own HTTP status and body. **Filters** receives the upstream response; the routing filter makes that response available to the rest of the chain.
10. **Filters** writes the downstream response back through the gateway. In the normal Reactor Netty forwarding path, `NettyWriteResponseFilter` writes the body after the downstream portion of the chain completes. **WebFlux** completes the original exchange with the client.

The distinction between the request path and the outbound URL explains a common debugging surprise. The matcher uses the original public path to choose a route. The filter changes the path only after that choice. The routing filter then uses the outbound URL built from the changed request. A backend `404` can therefore mean the gateway selected exactly the right route but sent the wrong path.

### What the threads are doing

Reactor Netty uses **event-loop threads**, which repeatedly handle network events for many connections. During ordinary forwarding, waiting for a catalog response does not require holding a Java thread idle for that request. The exchange, network connections, and any state needed by the request still occupy resources until it finishes.

A blocking call inside a predicate or filter changes that picture. While an event-loop thread waits for a synchronous database call or HTTP client, it cannot make progress on the other connections assigned to it. The failure can show up as slow order requests even when the blocking code was added for catalog traffic. Keep route matching local and cheap, and keep destination-specific network work out of predicates.

### See It Yourself

Add this logging configuration to the gateway’s `application.yml` for a local run. Restart and send the catalog request, followed by `GET /api/orders`.

```yaml
logging:
  level:
    org.springframework.cloud.gateway.handler.RoutePredicateHandlerMapping: TRACE
    org.springframework.cloud.gateway.handler.FilteringWebHandler: DEBUG
```

For the catalog call, look for the selected route and the filter chain. For the order `GET`, look for the absence of a gateway match. If you want to watch the URL change in a debugger, set breakpoints in `RoutePredicateHandlerMapping.lookupRoute`, `RouteToRequestUrlFilter.filter`, and `NettyRoutingFilter.filter`. Inspect the exchange path and route attributes at each stop. Keep verbose gateway logging local or time-bound during an incident; paths can contain customer identifiers, and per-request logs add work.

**Key points**
- Configuration becomes executable predicates and filters before the normal matching path uses them.
- `RoutePredicateHandlerMapping` selects a route; `FilteringWebHandler` runs its filter chain.
- `RouteToRequestUrlFilter` builds the outbound URL after the path change.
- Nonblocking forwarding saves waiting threads, not connections or memory.

## Make Route Changes Safe

A **fallback route** is a less specific route placed after preferred routes so it catches traffic they do not accept. It becomes risky when its matching rule quietly broadens the set of public methods or sends traffic to the wrong service. You can expose that risk with one request to a legacy catalog endpoint.

```mermaid
flowchart TD
    Product["GET catalog product"] --> Broad["Broad route checked first"]
    Broad --> LegacyWrong["Wrong: legacy handles product"]
    Product --> Narrow["Product route checked first"]
    Narrow --> Catalog["Catalog handles product"]
    Other["GET /api/catalog/legacy/sku-42 in the corrected configuration"] --> Miss["Other request misses product rule"]
    Miss --> LegacyRule["Explicit legacy route"]
    LegacyRule --> LegacyOK["Legacy handles its own path"]
```

1. **GET catalog product** represents `GET /api/catalog/products/sku-42`. With the wrong ordering, **Broad route checked first** matches the whole catalog namespace before the product rule gets a chance.
2. **Broad route checked first** sends the request to **Wrong: legacy handles product**. The gateway stops at the first match; a later, more specific path does not override it.
3. For the same **GET catalog product** request with the corrected configuration, **Product route checked first** matches and sends it to **Catalog handles product**.
4. **Other request misses product rule** illustrates a different request, such as `GET /api/catalog/legacy/sku-42`. It is not a product request, so it continues to **Explicit legacy route**.
5. **Explicit legacy route** accepts the named legacy path and method. **Legacy handles its own path** receives it. If that explicit route also fails to match, there is no legacy forwarding.

The wrong configuration puts `/api/catalog/**` first and matches any method. It is not merely a priority mistake: even moving it down would leave unreviewed paths and methods eligible for forwarding.

```yaml
spring:
  cloud:
    gateway:
      server:
        webflux:
          routes:
            - id: catalog-legacy
              order: -10 # Wrong: this broad route wins before catalog-product.
              uri: http://localhost:8083
              predicates:
                - Path=/api/catalog/**
              filters:
                - StripPrefix=2
            - id: catalog-product
              order: 0
              uri: http://localhost:8081
              predicates:
                - Path=/api/catalog/products/{sku}
                - Method=GET
              filters:
                - StripPrefix=2
```

The corrected version gives legacy traffic its own path and method. These are alternative catalog configurations, not additions to paste beside the existing `catalog-product` route. Keep `create-order` in the original route list if you try either variant. Port `8083` represents a legacy service that is not part of the two-backend demo.

```yaml
spring:
  cloud:
    gateway:
      server:
        webflux:
          routes:
            - id: catalog-product
              order: 0
              uri: http://localhost:8081
              predicates:
                - Path=/api/catalog/products/{sku}
                - Method=GET
              filters:
                - StripPrefix=2
            - id: catalog-legacy
              order: 10
              uri: http://localhost:8083
              predicates:
                - Path=/api/catalog/legacy/{sku} # Right: publish one legacy path.
                - Method=GET
              filters:
                - StripPrefix=2
```

### Separate matching failures from forwarding failures

A gateway `404` because no route matched and a downstream `404` because `/api/catalog/products/sku-42` arrived unchanged can look identical to the client. First establish whether the gateway selected a route. If it did, compare the outbound path with the backend’s access log. For example, changing `StripPrefix=2` to `StripPrefix=1` would send `/catalog/products/sku-42`, which the demo catalog does not serve. Changing the `Path` predicate would fix the wrong half of that problem.

A **connect timeout** limits how long establishing an outbound connection can take. A **response timeout** bounds waiting for a downstream response; it is not a substitute for measuring the full client-visible request time. Configure them deliberately rather than letting a slow destination accumulate an uncontrolled number of in-flight requests. These are illustrative values, not recommended defaults for every service. Merge this `httpclient` block into the same `webflux` mapping as `routes`.

```yaml
spring:
  cloud:
    gateway:
      server:
        webflux:
          httpclient:
            connect-timeout: 500 # Milliseconds.
            response-timeout: 2s # Duration.
```

A slow backend keeps outbound connections busy longer, which can leave new requests waiting for pooled connections. Once client timeouts or retries enter the picture, the gateway can receive more traffic precisely when the backend can process less. Set budgets with the client and service owners, then test with a slow or unavailable backend rather than only a fast localhost response. Don’t add retries to the order write merely because forwarding sometimes times out: the service may have accepted the request before the response was lost.

The `localhost` addresses in this lesson are for processes running on the same machine. Inside a container, `localhost` points to that container, not to the catalog container. In deployment, use a resolvable service address or a deliberately configured discovery destination. The public predicates and path filters can stay the same while the destination changes.

**Key points**
- Narrow an overly broad route; reordering alone does not reduce exposure.
- Diagnose a `404` by checking route selection and then the downstream path.
- Budget for slow destinations and bound the resources they keep occupied.
- Use deployable service addresses instead of carrying localhost into production.

## What Gateway Routing Is NOT

```mermaid
flowchart LR
    Request["Incoming request"] --> Route["Route selects a destination"]
    Route --> Membership["Instances: discovery"]
    Route --> Identity["Permissions: security"]
    Route --> Workflow["Business steps: service"]
```

1. **Incoming request** supplies facts such as the HTTP method and path. **Route selects a destination** uses those facts to decide which logical service should handle the request.
2. **Instances: discovery** is a separate responsibility. When a logical service has several running copies, discovering those copies and choosing one are not tasks for the path predicate.
3. **Permissions: security** is also separate. A route can match a request regardless of whether the caller has permission to perform the action; security must enforce that decision.
4. **Business steps: service** belongs to application code. The route sends the order request to its owner; it does not decide how the order is accepted or fulfilled. The three arrows mark boundaries, not a sequence of operations.

### Not Service Discovery

**Service discovery** finds the running instances of a named service. **Load balancing** chooses one of those instances for a request. The demo skips both by specifying an exact host and port. A destination such as `lb://catalog-service` expresses a logical service name instead, and requires Spring Cloud LoadBalancer and a source of service instances. Changing the URI alone won’t supply that infrastructure.

Use the direct URI when learning or when the network already provides a stable service address. Neither pattern changes how `Path` and `Method` decide whether the route is eligible.

### Not Authorization

**Authorization** decides whether an identified caller is allowed to take an action. A method predicate distinguishes `POST /api/orders` from `GET /api/orders`; it does not distinguish an authorized customer from an unauthorized caller. Similarly, hiding the backend URL in gateway configuration does not stop someone from calling the backend directly if they can reach it.

Publish only the routes you intend to support, enforce access with the appropriate security controls, and restrict network paths that would bypass those controls. Treat narrow routing as a reduction in exposed surface, not proof of permission.

### Not Business Orchestration

**Orchestration** coordinates multiple business actions, such as reserving stock, creating an order, and releasing stock if creation fails. A route can forward `POST /api/orders`; it cannot make those actions one reliable operation. Putting that workflow in gateway filters would tie it to an HTTP exchange and to a component shared by unrelated traffic.

Use routing for decisions that can be made from the request and routing configuration. Put decisions that depend on order state, inventory, or recovery in the service that owns the workflow.

**Key points**
- A service name does not discover its own instances.
- Matching a route grants no permission to use it.
- Forward a business request to its owner; don’t perform the workflow in the route.

## Putting It All Together

Review a route as a contract with two sides. On the client side, write down the method and path the gateway accepts. On the service side, write down the destination, method, and path the backend receives. If either side changes, ask whether the gateway rule is translating an intentional difference or masking an accidental one.

```mermaid
flowchart TD
    Contract["Public and backend contract"] --> Positive["Check accepted requests"]
    Positive --> Negative["Check rejected requests"]
    Negative --> Failure["Check a stopped backend"]
    Failure --> Release["Review and release"]
```

1. **Public and backend contract** records `GET /api/catalog/products/{sku}` to `GET /products/{sku}` and `POST /api/orders` to `POST /orders`. It states what must remain true as deployments change.
2. **Check accepted requests** sends both requests to the gateway and checks the downstream service, path, and status. This catches a wrong URI or strip count even if another service happens to return `200`.
3. **Check rejected requests** tries a wrong method and an extra path segment. The demo gateway should not select either route for those requests.
4. **Check a stopped backend** repeats a valid request with the order process stopped. The route still matches, but forwarding fails. The catalog should remain callable; this distinguishes an order destination problem from a gateway that cannot match requests at all.
5. **Review and release** checks any new route against existing priorities and tests before exposing it. This matters most when the change widens a path or adds a route that can match a request already in production.

For a repeatable local check, turn a few expectations into shell assertions. Run this against the original demo configuration with all three processes running. The script checks that each accepted request reaches the expected service and sees the expected path; it also checks exact status codes for the order write and an unpublished catalog path.

```bash
set -eu

gateway=http://localhost:8080

catalog_body=$(curl -fsS "$gateway/api/catalog/products/sku-42")
case "$catalog_body" in
  *'"service":"catalog"'*) ;;
  *) exit 1 ;;
esac
case "$catalog_body" in
  *'"path":"/products/sku-42"'*) ;;
  *) exit 1 ;;
esac

order_response=$(curl -fsS -w '\n%{http_code}' \
  -H 'Content-Type: application/json' \
  --data '{"sku":"sku-42"}' "$gateway/api/orders")
test "$(printf '%s\n' "$order_response" | tail -n 1)" = 201
case "$order_response" in
  *'"service":"orders"'*) ;;
  *) exit 1 ;;
esac
case "$order_response" in
  *'"path":"/orders"'*) ;;
  *) exit 1 ;;
esac

unpublished_status=$(curl -sS -o /dev/null -w '%{http_code}' \
  "$gateway/api/catalog/products/sku-42/internal")
test "$unpublished_status" = 404
```

The next route you add should be just as easy to explain: which public request matches, which backend receives it, what changes on the way, and which requests must not get through. If the answer depends on several overlapping patterns, simplify the rules before spelling the overlap out in a comment. It is easier to keep a public API stable when you can see its boundaries directly in the configuration.

**Key points**
- Verify both the public request and the backend’s observed request.
- Test negative cases so route changes don’t silently publish new paths.
- Exercise destination failure separately from route mismatch.
- Keep route definitions small enough to review as public API changes.
