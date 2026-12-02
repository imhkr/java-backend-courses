# Rate Limiting at the Edge

Northwind’s order dashboard refreshes every minute. After a deployment, all its workers restart together and ask for the same order at once. Those reads go through a gateway, the service that receives client HTTP requests and forwards them to Orders. By the time Orders starts refusing work, requests from another customer, Contoso, are already waiting.

The team runs two copies of the gateway and gives each copy a local counter. That helps on one machine, but a caller whose traffic lands on both copies gets two budgets. Adding a third copy to handle more connections would also give Northwind more opportunities to reach Orders.

The team moves the decision ahead of the network call to Orders. Either gateway can accept Northwind’s request, but both spend from the same budget in Redis, a server that holds the shared counter state. When Northwind runs out, the gateway returns HTTP `429 Too Many Requests`. It does not call Orders for that request.

Contoso can still make a request because it has a separate budget. The team now has an answer to two different questions: how much traffic one caller can send, and how much incoming traffic the gateway can handle. This lesson implements the first without mistaking it for the second.

**Rate limiting at the edge is deciding at the shared HTTP entry point whether to admit a request based on what remains of the caller’s request budget.**

## Choose the Budget and the Key

Start with what you want to protect. In this example, the gateway limits `GET` requests under `/orders/`. A *route* is a named rule that matches requests and selects a destination. Give the route the stable name `orders-read`, so you can discuss, measure, and change its policy without treating every order URL as a separate policy.

A *key* identifies whose budget to spend. Here, it is the verified client name, such as `northwind`. Northwind gets one budget for `orders-read`, regardless of which gateway receives the request or which order Northwind reads. Contoso gets another. If you keyed by order ID instead, Northwind could exhaust one budget and move on to the next order. If you gave everyone the same key, Northwind could exhaust Contoso’s budget.

A *token bucket* represents the budget as a balance that refills over time. An admitted request spends tokens. Three settings define the policy: the **replenish rate** is how many tokens the balance gains per second, the **burst capacity** is the maximum balance, and the **request cost** is how many tokens one admission spends. A new bucket starts full.

```mermaid
flowchart LR
    A["Order read"] --> B["Refill caller bucket"]
    B --> C{"At least one token?"}
    C -->|Yes| D["Spend one token"]
    D --> E["Send to Orders"]
    C -->|No| F["Return 429"]
```
1. **Order read** is a request matched to `orders-read`. The gateway identifies the caller before selecting the bucket.
2. **Refill caller bucket** adds the tokens earned since the last accounting timestamp, without going above the capacity.
3. **At least one token?** checks whether the resulting balance covers this route’s one-token request cost.
4. On **Yes**, **Spend one token** reduces the shared balance. **Send to Orders** then forwards the request.
5. On **No**, **Return 429** completes the gateway response without forwarding the request.

Use five tokens per second, a capacity of ten, and a cost of one. If twelve Northwind requests arrive in the same Redis clock second and the bucket starts full, ten are admitted and two are refused. If the balance reaches zero, one elapsed second makes five more admissions possible. If Northwind goes idle, the balance can recover to ten but cannot accumulate an hour’s worth of allowance.

That makes the bucket useful for traffic that arrives unevenly. A batch of ten reads can pass without requiring the client to space them exactly 200 milliseconds apart. The trade-off is that Orders must still tolerate ten reads arriving together. Burst capacity is permission to start work at once, not a queue that smooths delivery. Treat ten as a teaching value, not a recommendation for your service.

**Key points**
- The route identifies the policy; the key identifies who spends from it.
- Replenish rate controls sustained admission; capacity controls how much saved allowance can be spent at once.
- A denied request gets a response rather than waiting at the gateway for tokens.

## Build a Redis-Backed Gateway

Use Spring Cloud Gateway Server WebFlux, the gateway variant that performs network I/O without holding a request thread while it waits. A *filter* is logic that can run before or after forwarding, or complete the response on its own. The built-in `RequestRateLimiter` filter asks a `KeyResolver` for the caller’s key and a `RedisRateLimiter` for the admission decision.

The example uses HTTP Basic on the loopback interface so you can run it without an external identity service. Spring Security verifies the local username and password. The resulting *principal* is the authenticated identity that the resolver reads. The literal credentials below are only for the local exercise.

```mermaid
flowchart TD
    A["Client"] --> B["Spring Security"]
    B --> C["orders-read"]
    C --> H["RequestRateLimiter filter"]
    H -->|Resolve caller| D["clientKeyResolver"]
    D -->|Caller key| H
    H -->|Check route ID and caller key| E["RedisRateLimiter"]
    E --> F["Redis"]
    F -->|Decision and balance| E
    E -->|Decision and rate headers| H
    H -->|Allowed: continue filter chain| G["Orders"]
    H -->|Quota denied| I["Return 429"]
```
1. **Client** sends an order read with credentials to **Spring Security**, which authenticates the request.
2. The authenticated request matches **orders-read** and reaches its **RequestRateLimiter filter**.
3. The filter obtains the verified caller key from **clientKeyResolver**.
4. The filter passes the route ID and caller key to **RedisRateLimiter**, which asks **Redis** to check and update the bucket.
5. On a successful Redis evaluation, **RedisRateLimiter** returns the decision and rate headers to the filter. The filter continues the chain toward **Orders** on admission or returns **429** on quota denial.

Use this `pom.xml` for the gateway. The Spring Cloud bill of materials is a managed set of dependency versions; importing it lets the gateway starter use the version from the selected release train.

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
    <artifactId>orders-edge</artifactId>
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
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-data-redis-reactive</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-security</artifactId>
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

In `src/main/java/com/example/edge/EdgeApplication.java`, declare the resolver and a security filter chain. The security chain rejects unauthenticated requests before they reach gateway routing. The resolver itself does not verify a password or trust a claim from a request header; it reads the identity already established by Spring Security.

```java
package com.example.edge;

import java.security.Principal;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.gateway.filter.ratelimit.KeyResolver;
import org.springframework.context.annotation.Bean;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.reactive.EnableWebFluxSecurity;
import org.springframework.security.config.web.server.ServerHttpSecurity;
import org.springframework.security.core.userdetails.MapReactiveUserDetailsService;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.web.server.SecurityWebFilterChain;

@SpringBootApplication
@EnableWebFluxSecurity
public class EdgeApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(EdgeApplication.class, arguments);
    }

    @Bean
    SecurityWebFilterChain securityFilterChain(ServerHttpSecurity http) {
        return http
                .authorizeExchange(exchanges -> exchanges.anyExchange().authenticated())
                .httpBasic(Customizer.withDefaults())
                .build();
    }

    @Bean
    MapReactiveUserDetailsService demoUsers() {
        return new MapReactiveUserDetailsService(
                User.withUsername("northwind")
                        .password("{noop}northwind-dev") // Loopback demo only.
                        .roles("CLIENT")
                        .build(),
                User.withUsername("contoso")
                        .password("{noop}contoso-dev")
                        .roles("CLIENT")
                        .build());
    }

    @Bean
    KeyResolver clientKeyResolver() {
        return exchange -> exchange.getPrincipal()
                .map(Principal::getName) // Spend from the authenticated identity's budget.
                .filter(name -> !name.isBlank());
    }
}
```

The following `src/main/resources/application.yml` applies the policy to the route. The expression `#{@clientKeyResolver}` selects the Spring bean by name. Use the named arguments for this filter rather than a comma-separated shortcut, so the resolver and the three bucket settings are explicit.

```yaml
server:
  address: 127.0.0.1
  port: 8080

spring:
  data:
    redis:
      host: 127.0.0.1
      port: 6379
  cloud:
    gateway:
      server:
        webflux:
          routes:
            - id: orders-read
              uri: http://127.0.0.1:8081
              predicates:
                - Path=/orders/**
                - Method=GET
              filters:
                - name: RequestRateLimiter
                  args:
                    key-resolver: "#{@clientKeyResolver}"
                    redis-rate-limiter.replenishRate: 5
                    redis-rate-limiter.burstCapacity: 10
                    redis-rate-limiter.requestedTokens: 1
```

Run Redis from `compose.yml`. Both gateway processes will connect to this one server. Publishing the port on `127.0.0.1` keeps this demo instance off external interfaces.

```yaml
services:
  redis:
    image: redis:8
    ports:
      - "127.0.0.1:6379:6379"
```

Use `demo/OrdersUpstream.java` as the Orders service. It serves one known order and prints a line when it receives a request. That line lets you distinguish a rejection at the edge from a request that reached the service.

```java
package com.example.orders;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

public final class OrdersUpstream {

    private OrdersUpstream() {
    }

    public static void main(String[] arguments) throws IOException {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 8081), 0);
        server.createContext("/orders/42", OrdersUpstream::readOrder);
        server.start();
    }

    private static void readOrder(HttpExchange exchange) throws IOException {
        try {
            if (!exchange.getRequestMethod().equals("GET")
                    || !exchange.getRequestURI().getPath().equals("/orders/42")) {
                exchange.sendResponseHeaders(404, -1);
                return;
            }

            System.out.println("Orders received GET /orders/42");
            byte[] payload = "{\"id\":42,\"status\":\"READY\"}"
                    .getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, payload.length);
            try (var responseBody = exchange.getResponseBody()) {
                responseBody.write(payload);
            }
        } finally {
            exchange.close();
        }
    }
}
```

From the project root, start Redis and check that it is ready. Run the Java source launcher and Maven command in separate terminals so both processes stay up. The first authenticated request after an idle period should reach Orders and return `200`. A request without credentials gets `401` before Redis is consulted.

```bash
docker compose up -d redis
docker compose exec -T redis redis-cli PING

# In a second terminal:
java demo/OrdersUpstream.java

# In a third terminal:
mvn spring-boot:run

# Once the gateway is listening:
curl -si -u northwind:northwind-dev http://127.0.0.1:8080/orders/42
curl -si http://127.0.0.1:8080/orders/42
```

**Key points**
- Use the WebFlux gateway starter and reactive Redis support together.
- Read the budget key from the verified identity, not from a caller-chosen value.
- Keep an observable Orders endpoint so you can check that denied requests never reached it.

## Under the Hood

The gateway decides what policy applies, but it does not hold the live balance. Following one request from the route definition to Redis explains why two gateway processes can enforce one budget, and why a slow Redis connection affects even requests that eventually get rejected.

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Gateway
    participant L as Limiter
    participant R as Redis
    participant O as Orders
    C->>G: GET /orders/42
    G->>L: Check route and caller
    L->>R: Run bucket script
    R-->>L: Decision and balance
    L-->>G: Decision and headers
    alt Allowed
        G->>O: GET /orders/42
        O-->>G: Order response
        G-->>C: 200 and rate headers
    else Denied
        G-->>C: 429 and rate headers
    end
```
1. **Client** sends `GET /orders/42` to **Gateway**, which authenticates the request and matches the route.
2. **Gateway** asks **Limiter** to check the route and caller. The route ID selects the settings, and the caller key alone names the Redis bucket. If another route must not share Northwind's balance, include the route ID in the resolved key.
3. **Limiter** asks **Redis** to run the bucket script. Redis performs the read, refill, admission check, and update without another request interleaving those operations on the same server.
4. **Redis** returns the decision and balance to **Limiter**. Limiter translates those values into a decision and response headers for **Gateway**.
5. If allowed, **Gateway** sends the request to **Orders**. Orders returns the order response, and Gateway returns the successful demo response with rate headers to **Client**.
6. If denied, **Gateway** returns `429` with rate headers to **Client**. This branch makes no call to **Orders**.

### When the Route Is Built

On startup, Spring Boot creates the application’s security and gateway components and the reactive Redis client infrastructure. The application supplies the `clientKeyResolver` bean. The gateway supplies `RequestRateLimiterGatewayFilterFactory` and, with reactive Redis support available, the `RedisRateLimiter`. It does not preallocate Redis keys for Northwind or Contoso.

When Gateway builds the routes, `RouteDefinitionRouteLocator` turns the configuration for `orders-read` into a route with predicates and filters. A *predicate* is a condition that must match the request; here the conditions are the path and the HTTP method. The filter factory’s `apply` method builds the request filter from its configuration. The resolver expression selects the bean, and the limiter keeps the route’s integer settings keyed by route ID. Those settings belong in the gateway process; the changing balances do not.

### When a Request Arrives

Spring Security runs its WebFlux security filters before the request reaches gateway route handling. On a successful login, the verified identity is available to `ServerWebExchange.getPrincipal()`. A `ServerWebExchange` carries the request, response, and per-request attributes. Gateway can therefore use identity established earlier in the same request rather than parsing credentials again inside the limiter.

`RoutePredicateHandlerMapping` finds `orders-read` and makes the matched route available on the exchange. `FilteringWebHandler` runs the ordered chain of global and route filters. The rate-limiting filter calls `clientKeyResolver`, which emits `northwind`. If the resolver emits no key, the filter denies by default with `403` rather than creating an anonymous bucket or bypassing the check. With the security configuration above, a caller without valid credentials is already stopped with `401`.

With a key present, the filter calls `RedisRateLimiter.isAllowed` with the route ID and key. The result is a Reactor `Mono`, a publisher that delivers at most one result. The gateway does not block a request thread waiting for Redis. Reactor Netty handles HTTP I/O on event-loop threads, which handle many connections, and the reactive Redis client uses Lettuce for Redis I/O. The filter continues when the decision arrives; do not assume the continuation always runs on the same thread. A resolver that calls a blocking database client would undermine this design even though its return type is a `Mono`.

### What Redis Does

`RedisRateLimiter` uses `ReactiveStringRedisTemplate` to execute a Lua script, a small program run by Redis itself. The limiter uses two Redis keys for the bucket: one for the remaining tokens and one for the last accounting timestamp. Their names use the same Redis Cluster *hash tag*, the portion inside braces that determines where both keys are placed. If you use Redis Cluster, the two keys must be in the same slot so the script can operate on them together.

The script reads the current Redis time in whole seconds and loads the balance and last timestamp. A missing balance starts at capacity. If the last balance was two and one second elapsed, the example policy refills it to seven. The script checks whether seven covers the one-token cost, subtracts one if it does, and returns permission with a balance of six. If there are not enough tokens, it returns a denial and does not subtract any. There is no background refill job: the script accounts for elapsed time when a request arrives.

The script also writes the updated balance and timestamp with an expiration. The expiry is twice the time needed to fill a bucket from empty, rounded down to whole seconds; it is four seconds with capacity ten and refill rate five. An idle bucket can disappear because it would already be full on its next use. The expiry is not a four-second quota window. A frequently accessed bucket can stay in Redis as requests keep renewing its state, including requests that are denied.

Putting the decision in a script matters more than putting the counter in Redis. If two gateway processes separately read a balance of one and then each send a write, both could admit a request. With the script, the first check spends the token before the second check can see the bucket. This is atomic admission on the Redis server handling those keys, not a guarantee that every write will survive a Redis failover.

### How the Response Is Written

The limiter turns the script result into a `RateLimiter.Response`. The gateway filter adds the rate-limit headers from that response. `X-RateLimit-Remaining` is a token balance at decision time, not a promise that those tokens will still be available when the client sends another request. For a request cost greater than one, it is not even a count of remaining requests.

On admission, the filter continues the chain. For this HTTP route, `NettyRoutingFilter` makes the downstream call and `NettyWriteResponseFilter` writes the downstream response back as the chain unwinds. On denial, the rate-limiting filter sets `429` and completes the response without calling the downstream routing filter. The token was spent before the call to Orders; if Orders responds with `500`, the limiter does not refund it.

### See It Yourself

Set a breakpoint in `RequestRateLimiterGatewayFilterFactory.apply` to see filter construction and another in `RedisRateLimiter.isAllowed` to see the route and key for each matching request. Set a third in `NettyRoutingFilter.filter`: an admitted order read reaches it, while a rate-limited read does not. Use breakpoints to trace control flow, not to test timing; a pause can allow a bucket to refill.

In the isolated demo, open a terminal and watch Redis while you send authenticated requests. Look for the script invocation and its activity on the balance and timestamp keys. Stop the monitor when you finish. It can expose request-derived key values and adds work to Redis, so it is not a production tracing strategy.

```bash
docker compose exec -T redis redis-cli MONITOR
```

**Key points**
- The gateway builds and holds policy configuration; Redis holds the changing bucket state.
- One script checks and updates the balance, so replicas do not spend the same token twice during normal operation.
- The gate runs before downstream routing, and an admitted request spends tokens regardless of the downstream result.

## Keep the Limit Useful Under Load

### Do Not Let the Caller Choose the Bucket

This resolver is tempting when a client already sends `X-Client-Id`. Do not register it. A caller can change that header on every request, gaining a fresh bucket each time. It can also claim another caller’s key and spend that caller’s budget.

```java
package com.example.edge;

import org.springframework.cloud.gateway.filter.ratelimit.KeyResolver;
import reactor.core.publisher.Mono;

public final class UnsafeClientKey {

    private UnsafeClientKey() {
    }

    public static KeyResolver fromHeader() {
        return exchange -> Mono.justOrEmpty(
                exchange.getRequest().getHeaders().getFirst("X-Client-Id")); // Caller-chosen key.
    }
}
```

The `clientKeyResolver` from the working example ignores that header. In production, choose the verified identity that matches your contract. A per-user key isolates users, but it does not cap the total traffic of a customer with many users. A per-customer key caps the customer’s traffic, but a single busy integration can spend the whole customer budget. If identities come from multiple issuers, make sure identical names from different issuers cannot resolve to the same key. Do not put passwords or bearer tokens in Redis keys.

### Make the Request Cost Fit

Suppose a more expensive route should admit one request per minute on average. The settings are still expressed in tokens per second, bucket capacity, and tokens per request. The following replacement for the filter’s `args` is wrong: a bucket that holds at most ten tokens will never pay a sixty-token cost.

```yaml
args:
  key-resolver: "#{@clientKeyResolver}"
  redis-rate-limiter.replenishRate: 1
  redis-rate-limiter.burstCapacity: 10 # Wrong: the bucket cannot reach the request cost.
  redis-rate-limiter.requestedTokens: 60
```

Use a capacity of sixty to permit one request from a full bucket. After that admission, the bucket earns back the next request’s cost at one token per second. This is a refill policy, not a calendar-minute window that resets for every caller at the same instant.

```yaml
args:
  key-resolver: "#{@clientKeyResolver}"
  redis-rate-limiter.replenishRate: 1
  redis-rate-limiter.burstCapacity: 60 # Right: a full bucket can pay for one request.
  redis-rate-limiter.requestedTokens: 60
```

### Decide What a Redis Failure Means

A denial and an unavailable limiter are not the same event. The built-in Redis limiter *fails open* on Redis execution errors that it handles: it returns an allowed decision rather than blocking every client dependent on that Redis instance. That preserves access during an outage, but it also removes the protection precisely when the system has a fault.

```mermaid
flowchart TD
    A["Matched order read"] --> B["Ask Redis"]
    B -->|Allowed| C["Forward to Orders"]
    B -->|Denied| D["Return 429"]
    B -->|Handled Redis error| E["Fallback allows"]
    E --> C
```
1. **Matched order read** has a route and caller key, so the filter proceeds to **Ask Redis**.
2. On **Allowed**, **Forward to Orders** sends a request approved by the bucket.
3. On **Denied**, **Return 429** reports that Redis evaluated the policy and found insufficient tokens.
4. On **Handled Redis error**, **Fallback allows** provides permission without a confirmed bucket decision. **Forward to Orders** then sends the request anyway.

Observe this behavior only in the local environment. With the gateway and Orders running, stop Redis, send a request, and watch the Orders terminal. The request can take longer while the Redis client detects the failure. On the built-in allowance fallback, `X-RateLimit-Remaining: -1` is not a balance; it indicates that the limiter did not obtain one. Start Redis again before running the shared-budget exercise.

```bash
docker compose stop redis
curl -si -u northwind:northwind-dev http://127.0.0.1:8080/orders/42
docker compose up -d redis
docker compose exec -T redis redis-cli PING
```

If sending unmetered traffic is worse than refusing traffic, choose a limiter or admission layer that explicitly *fails closed*: it refuses admission when it cannot establish permission. Return `503 Service Unavailable` for that dependency failure rather than implying the caller spent its quota. Changing the denial status on the built-in filter does not turn its allowed fallback into a denial. If you choose to fail open, keep independent overload protection at Orders so a Redis incident does not immediately become an Orders incident.

Measure denials, decision latency, and Redis errors separately. When Redis slows down, pending decisions can accumulate at the gateway even though the gateway is not blocking one thread per request. Every evaluated request still costs Redis work, including every denial. Count and time decisions by route; avoid creating a distinct metric label for each caller, which makes metric storage grow with your customer base.

For a genuine `429`, clients should honor `Retry-After` if you provide it. The built-in limiter’s rate headers do not supply that retry instruction. A client without one should use bounded retries with increasing delays and some randomness, so a batch of rejected clients does not return together at the next refill boundary. Returning a `429` is cheap compared with forwarding to Orders, but repeatedly provoking it is not free.

**Key points**
- Bind each budget to a verified, stable identity and test that changing a header cannot reset it.
- A full bucket must cover at least one request’s cost.
- Test Redis loss explicitly; the built-in execution-error fallback can allow unmetered traffic.

## What Rate Limiting at the Edge Is NOT

Use the limiter to answer an admission question. Three neighboring questions require different controls, even when the same gateway is involved.

```mermaid
flowchart TD
    A["Failure to prevent"] -->|Unknown caller| B["Authentication"]
    A -->|Too many starts| C["Rate limit"]
    A -->|Too much active work| D["Concurrency limit"]
    A -->|Disputed usage| E["Usage ledger"]
```
1. **Failure to prevent** is the problem you want a control to solve. Identify it before choosing a mechanism.
2. For **Unknown caller**, **Authentication** verifies the identity. That identity can then be used as the rate-limit key.
3. For **Too many starts**, **Rate limit** limits how quickly requests can be admitted and how large a burst can pass.
4. For **Too much active work**, **Concurrency limit** caps how many admitted operations can run at once.
5. For **Disputed usage**, **Usage ledger** keeps durable records of consumption that can be audited and reconciled.

### Not Authentication

A limiter does not prove who sent a request or whether that caller is allowed to read order `42`. The demo uses Spring Security to establish a principal. Orders still needs an authorization decision: whether this authenticated caller has permission to read this particular order. Spending a token is not evidence of that permission.

### Not a Concurrency Limit

A concurrency limit caps operations that have started but not finished. If Orders sustains five admissions per second and each read takes eight seconds, roughly forty reads can be in progress at steady state. That is an illustration of the relationship between arrival rate and service time, not a capacity estimate. When Orders slows down, the same admission rate produces more active work. A separate limit where Orders consumes the scarce resource can protect it from that buildup.

### Not a Usage Ledger

A usage ledger records events durably enough to explain a bill or an entitlement balance. The token bucket intentionally forgets idle state. It also spends on admission rather than on a successful read or a unique business operation. If a client retries a request after losing a response, both attempts can spend tokens. Do not reconstruct a customer’s bill from the current bucket balance.

**Key points**
- Authenticate the caller and authorize the operation independently of the quota check.
- Limit concurrent work separately when service time can rise under load.
- Use durable usage records when you must account for business consumption.

## Putting It All Together

The acceptance test should answer the question that motivated the change: does Northwind have one budget when requests land on two gateway processes? Start another copy with the same application configuration and a different HTTP port. Keep both replicas pointed at the same Redis instance, with the same `orders-read` ID and limiter settings.

```mermaid
flowchart LR
    A["Northwind"] --> B["Gateway 8080"]
    A --> C["Gateway 8082"]
    D["Contoso"] --> C
    B --> E["Shared Redis"]
    C --> E
    B -->|Admitted reads| F["Orders"]
    C -->|Admitted reads| F
```
1. **Northwind** sends reads to **Gateway 8080** and **Gateway 8082**. Changing the port changes the receiving process, not the caller’s identity.
2. **Contoso** sends a read to **Gateway 8082**. The same process resolves a different key for this client.
3. **Gateway 8080** and **Gateway 8082** both ask **Shared Redis** for their decisions. Northwind’s balance is shared across the two processes; Contoso has a separate bucket.
4. Only **Admitted reads** from either gateway go to **Orders**. That service does not see the requests that were denied at the edge.

Run the second process in its own terminal. Then send a local burst that alternates ports and varies the header the working resolver ignores.

```bash
mvn spring-boot:run -Dspring-boot.run.arguments=--server.port=8082
```

```bash
for attempt in {1..24}; do
  port=$((8080 + 2 * (attempt % 2)))
  curl -sS -u northwind:northwind-dev \
    -H "X-Client-Id: invented-${attempt}" \
    -o /dev/null -w "port=${port} status=%{http_code}\n" \
    "http://127.0.0.1:${port}/orders/42" &
done
wait

curl -si -u contoso:contoso-dev http://127.0.0.1:8082/orders/42
```

With healthy services, an idle Northwind bucket, and a burst fast enough to exhaust it, expect a mix of `200` and `429`. Do not assert an exact count from this command: the requests can cross a Redis clock boundary, and connection and authentication time affect when they reach the limiter. Check that the varying `X-Client-Id` values do not give Northwind fresh budgets, that Contoso can still read, and that Orders receives only the admitted requests.

For a more controlled cross-replica check, run both processes with the one-request-per-minute configuration and let the bucket recover fully. Send one authenticated Northwind read to port `8080`, then promptly send another to `8082`. The first should be admitted and the second should return `429`. Send Contoso’s first read to `8082`; it should still be admitted. That sequence checks sharing and isolation separately, without requiring a burst to fit inside one clock second.

Before putting the policy on a real route, agree on who owns the budget, what burst Orders can absorb, and what happens when Redis cannot answer. Then watch both sides of the boundary. A `429` at the gateway proves only that a request was refused. The useful operational result is that refused traffic never reaches Orders and eligible callers still receive service.

**Key points**
- Test the same caller across two replicas and a different caller on the same replica.
- Verify both the client response and the absence of downstream work on denied requests.
- Treat Redis failure behavior and burst size as explicit policy choices, not incidental defaults.
