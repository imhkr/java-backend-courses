# The Spring Cloud Toolbox

The orders team starts with one Spring Boot application and one inventory process. When `GET /orders/42/availability` arrives, the application calls `http://localhost:8081`. The setup fits on one laptop, and anyone debugging it knows exactly where to look.

Then inventory gets a second copy. Each running copy is an *instance*. In production, neither inventory instance shares a machine with orders, and a deployment can change both addresses. The calling code hasn't changed, but `localhost:8081` now points back to the orders host, not to either inventory instance.

The team's first fix is to put a list of addresses in `application.yml`. That solves the immediate problem, but any inventory deployment that changes the listed addresses also requires an orders configuration update. Worse, when one instance stalls, orders keeps waiting for it. Finding an address, choosing among addresses, and deciding how long to wait are three different problems.

The next version gives inventory a stable service name, `inventory`. Orders uses that name to get a list of instances and choose one for each call. The team sets a wait limit separately. It doesn't deploy a gateway or a central configuration server just to make this one call work.

**Spring Cloud is a family of optional Spring projects that solve recurring problems in systems of separately deployed services, such as finding instances, routing requests, sharing configuration, and handling remote failures.**

## Start With the Problem, Not the Starter

Spring Boot runs an individual application. Spring Cloud adds tools for problems that appear *between* applications. You can have ten Spring Boot services and no Spring Cloud components if your deployment platform already handles the jobs you need.

*Service discovery* turns a stable name such as `inventory` into a list of instance addresses. A *service registry* is one way to supply that list: it records which instances are known for each name. Spring Cloud Netflix Eureka provides a registry and a client that can read it. *Client-side load balancing* means the calling application chooses an instance from the list. Spring Cloud LoadBalancer does that choosing. Discovery answers “what are my candidates?” LoadBalancer answers “which candidate should this call use?”

```mermaid
flowchart LR
    Orders["Orders"] --> Name["Inventory service name"]
    Name --> Discovery["Discovery"]
    Discovery --> Candidates["Candidate instances"]
    Candidates --> Balancer["LoadBalancer"]
    Balancer --> Instance["One inventory instance"]
```

1. **Orders** starts with the lookup key shown as **Inventory service name**: `inventory`.
2. **Inventory service name** goes to **Discovery**, which looks up instances under that key rather than resolving it as an ordinary host name.
3. **Discovery** returns **Candidate instances**. This list can be empty, and an address on it can already be out of date.
4. **Candidate instances** go to **LoadBalancer**, so the caller doesn't need to maintain its own selection code.
5. **LoadBalancer** selects **One inventory instance** when a candidate is available. The HTTP client, not the selector, then sends the request.

The distinction also helps you decide what else to install:

| If the problem is… | Consider… | What it doesn't do for you |
|---|---|---|
| Orders needs current inventory addresses and must choose one | Eureka for discovery; Spring Cloud LoadBalancer for selection | An address on the list doesn't prove the next request will succeed. |
| Public clients need one entry point with routing rules | Spring Cloud Gateway, a proxy that receives and forwards HTTP requests | It doesn't have to sit between every pair of internal services. |
| Multiple services need configuration from a shared source | Spring Cloud Config, which serves external configuration to clients | It doesn't make every application adopt a changed value at the same instant. |
| Calls to a failing dependency keep consuming resources | Spring Cloud CircuitBreaker with a provider such as Resilience4j | A circuit breaker can temporarily stop attempts; it doesn't make an unsafe operation safe to repeat. |
| A producer should publish a record without waiting for its consumers to finish | Spring Cloud Stream, which connects application inputs and outputs to a message broker such as Kafka | Publishing a record doesn't mean a consumer has finished processing it. |
| A request is slow and you need to know where it spent time | Spring Boot Actuator and Micrometer for measurements and traces across calls | You still need to configure collection and decide what signals deserve an alert. |

One migration trap: **Ribbon is gone from current Spring Cloud. Spring Cloud LoadBalancer replaces it.** A tutorial that tells you to add Ribbon or customize a Ribbon rule is describing an older application. The durable idea is choosing an instance on the caller side; the library that implements it has changed.

**Key points**
- Start with a failure or operational burden you can name, then pick the component that addresses it.
- Discovery supplies candidates; Spring Cloud LoadBalancer selects one; the HTTP client sends the request.
- Ribbon is not an option in the current Spring Cloud stack.

## Make One Service-Name Call

Build the orders side first, using two fixed inventory addresses. This separates the client wiring from running a registry. Spring Cloud's simple discovery client can read instance addresses from configuration, which makes it useful for a local demonstration. It doesn't track deployments, so these two addresses aren't a production discovery strategy.

Use the Spring Cloud *release train*, a coordinated set of project releases, through its Maven *bill of materials* (BOM). The BOM manages dependency versions. Importing it doesn't add a gateway, registry, or any other runtime feature. The dependencies you declare decide what is on the classpath.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
                             https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>orders</artifactId>
    <version>0.0.1-SNAPSHOT</version>

    <properties>
        <java.version>25</java.version>
    </properties>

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
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-restclient</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.cloud</groupId>
            <artifactId>spring-cloud-starter-loadbalancer</artifactId>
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

The `loadbalancer` starter adds the selection machinery. Your code opts a `RestClient.Builder` into it with `@LoadBalanced`. `RestClient` is a synchronous HTTP client: the calling thread waits for the response. You can keep an ordinary builder for calls to literal hosts; in this application the inventory builder is the only one you declare.

```java
package com.example.orders;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.client.loadbalancer.LoadBalanced;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}

@Configuration(proxyBeanMethods = false)
class InventoryHttpConfiguration {

    @Bean
    @LoadBalanced // This builder treats the URI host as a service name.
    RestClient.Builder inventoryRestClientBuilder() {
        HttpClient transport = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(300))
                .build();
        JdkClientHttpRequestFactory requests =
                new JdkClientHttpRequestFactory(transport);
        requests.setReadTimeout(Duration.ofMillis(700));

        return RestClient.builder().requestFactory(requests);
    }
}
```

The connection timeout limits how long the transport waits to establish a new connection. Spring's request implementation enforces the factory's read timeout by cancelling a pending exchange or closing the response body stream when the timer expires. Neither setting is a deadline for the whole incoming orders request. These are example values for the exercise, not production targets.

Configure the candidates in `src/main/resources/application.yml`. For this exercise, assume two inventory processes are already listening on the listed ports. Each serves `GET /availability/{orderId}` as plain text. If you control the instances, return `available via 8081` from one and `available via 8082` from the other so you can see which one answered.

```yaml
spring:
  application:
    name: orders
  cloud:
    discovery:
      reactive:
        enabled: false
      client:
        simple:
          instances:
            inventory:
              - uri: http://localhost:8081
              - uri: http://localhost:8082
server:
  port: 8080
```

The application builds the client once and reuses it. The controller owns the incoming route; `InventoryClient` owns the outgoing call.

```java
package com.example.orders;

import org.springframework.cloud.client.loadbalancer.LoadBalanced;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;

@RestController
public class OrderAvailabilityController {

    private final InventoryClient inventory;

    OrderAvailabilityController(InventoryClient inventory) {
        this.inventory = inventory;
    }

    @GetMapping("/orders/{orderId}/availability")
    String availability(@PathVariable("orderId") long orderId) {
        return inventory.availability(orderId);
    }
}

@Component
class InventoryClient {

    private final RestClient client;

    InventoryClient(@LoadBalanced RestClient.Builder builder) {
        this.client = builder.baseUrl("http://inventory").build();
    }

    String availability(long orderId) {
        return client.get()
                .uri("/availability/{orderId}", orderId)
                .retrieve()
                .body(String.class);
    }
}
```

```mermaid
flowchart LR
    Caller["Caller"] --> Controller["OrderAvailabilityController"]
    Controller --> Client["InventoryClient"]
    Client --> Choice["LoadBalancer"]
    Choice --> First["Inventory on port 8081"]
    Choice --> Second["Inventory on port 8082"]
```

1. **Caller** sends `GET /orders/42/availability` to **OrderAvailabilityController**.
2. **OrderAvailabilityController** takes `42` from the path and asks **InventoryClient** for the availability text.
3. **InventoryClient** makes a request with `inventory` as the logical host. The client interceptor asks **LoadBalancer** to resolve that host to one instance.
4. **LoadBalancer** can choose **Inventory on port 8081**, in which case the HTTP client sends the request to that port.
5. **LoadBalancer** can instead choose **Inventory on port 8082**. These arrows are alternatives, not two calls; the controller returns the text from the chosen instance if the call succeeds.

Run orders from the Maven project directory. With both inventory processes running, repeat the call and compare the response bodies.

```bash
mvn spring-boot:run
```

```bash
curl -i http://localhost:8080/orders/42/availability
curl -i http://localhost:8080/orders/42/availability
```

**Key points**
- The BOM manages versions; the starter and `@LoadBalanced` supply and opt into behavior.
- The host `inventory` is a lookup key on this client, not the network address used on the wire.
- Fixed discovery entries let you test this call without a registry, but they don't follow instance changes.

## Under the Hood

The decisive line isn't `baseUrl("http://inventory")`. A plain `RestClient` can take that same URL. The difference is which request interceptors the builder installs. An *interceptor* sits in the HTTP client's execution chain and can inspect or change a request before handing it to the transport.

### What Startup Builds

Spring creates the `RestClient.Builder` bean from `InventoryHttpConfiguration`. The `@LoadBalanced` annotation acts as a qualifier that identifies it as a builder to customize. Spring Cloud's `LoadBalancerRestClientBuilderBeanPostProcessor` adds the interceptor used for load-balanced execution. A *bean post-processor* is a Spring component that can customize a managed object as it's initialized. The injected builder therefore carries the interception behavior when `InventoryClient` calls `build()`.

Startup also makes the configured candidate list available through `SimpleDiscoveryClient`. Entries under `inventory` describe two addresses; loading them doesn't open two sockets or check whether either process is listening. The client is built at startup, but the instance isn't chosen at startup. That separation lets the client be reused even when a discovery source changes its list.

Spring Cloud LoadBalancer keeps configuration for each service name in a separate child application context, a small container for that service's selection components. By default, it initializes this context lazily, on first use of the service name. A first request to `inventory` can therefore do setup work that subsequent calls don't have to repeat.

### What One Call Does

Assume the configured list is nonempty, the selected instance responds successfully, and load-balanced retries haven't been enabled. The diagram omits the controller and shows the default selection path. The **Selector** is a `RoundRobinLoadBalancer`, which takes turns through a list of instances rather than inspecting their current load.

```mermaid
sequenceDiagram
    participant Rest as RestClient
    participant Gate as Interceptor
    participant Client as BlockingLoadBalancerClient
    participant Pick as Selector
    participant List as Supplier
    participant Exec as Remaining HTTP execution chain
    participant Wire as Transport
    Rest->>Gate: Execute logical request
    Gate->>Client: Execute for inventory
    Client->>Pick: Choose an instance
    Pick->>List: Get candidate list
    List-->>Pick: Return candidates
    Pick-->>Client: Return selection result
    Client->>Exec: Continue with request wrapped for selected instance
    Exec->>Wire: Send to reconstructed URI
    Wire-->>Exec: Return HTTP response
    Exec-->>Client: Return HTTP response
    Client-->>Gate: Return HTTP response
    Gate-->>Rest: Return HTTP response
```

1. **RestClient** expands the path variable. When `body(String.class)` triggers execution, the request for `http://inventory/availability/42` reaches the **Interceptor** before the transport sends it.
2. The **Interceptor**, `LoadBalancerInterceptor`, reads `inventory` from the URI host and calls **BlockingLoadBalancerClient** to execute the request. The blocking client asks the **Selector** to choose an instance for that service name.
3. The **Selector** asks the **Supplier**, a `ServiceInstanceListSupplier`, for the current candidate list. Keeping the list behind a supplier lets the same selection code work with different discovery sources.
4. The **Supplier** returns the candidates to the **Selector**. Depending on the supplier chain, those candidates may come from a cache rather than a new discovery lookup. In this example the underlying discovery source is `SimpleDiscoveryClient`, not a remote registry.
5. The **Selector** returns its selection result to **BlockingLoadBalancerClient**. The default round-robin selector advances an atomic position and uses it to index the list when choosing among multiple candidates. The initial position needn't correspond to the first YAML entry.
6. **BlockingLoadBalancerClient** executes the load-balancer request with the selected instance. That request wraps the original HTTP request and resumes the **Remaining HTTP execution chain**. The wrapper exposes the reconstructed URI, for example `http://localhost:8082/availability/42`, with the original path intact.
7. The **Transport**, backed here by the JDK HTTP client through `JdkClientHttpRequestFactory`, sends the request to that URI. The response returns through the execution chain to **BlockingLoadBalancerClient**.
8. **BlockingLoadBalancerClient** returns the response through the **Interceptor** to **RestClient**. As part of `body(String.class)`, the response spec applies its status handlers before converting the body to text.

The list contains `ServiceInstance` objects. Each describes a destination; it doesn't hold an open connection or reserve capacity there. The round-robin position is local to the selector in the orders process. Another orders replica has its own position and can pick the same inventory address at the same time. Selection also happens before the transport knows whether a connection can be reused. Equal turns at selection are not equal active connections, equal work, or equal response times.

The incoming MVC request runs on a server request thread. The client-facing load-balancer path is synchronous even though the supplier and selector expose reactive types: `BlockingLoadBalancerClient` waits for the selection result. The transport may perform I/O on its own threads, but that does not free the MVC request thread. The caller still waits for this path to finish.

Selection and connection establishment can each fail before an HTTP response is received. If the selector has no candidate, `BlockingLoadBalancerClient` fails the execution before an HTTP request goes out. If a candidate exists but its port no longer accepts connections, the failure happens in the transport. An inventory process that receives the request and returns an HTTP error is different again: address selection and transport both worked, but the remote operation failed. Keeping those cases distinct makes diagnosis much faster.

### See It Yourself

Set breakpoints in `LoadBalancerInterceptor.intercept`, `BlockingLoadBalancerClient.choose`, and `RoundRobinLoadBalancer.choose`. Send the same `curl` request twice. At the interceptor, inspect the original URI host. In the selector, inspect the list and the chosen instance. Continue to the inventory process and compare its listening port with the selection. Then stop one inventory process without changing `application.yml` and repeat. The fixed source still offers that address: a transport failure after a valid selection is the behavior this experiment is meant to expose.

**Key points**
- Startup builds an intercepted client; the service-specific selector is normally initialized on first use.
- Each call obtains candidates, selects one, and rewrites the destination before opening or reusing a connection.
- The MVC request thread waits for selection and HTTP execution on this synchronous path.
- No candidates, a connection failure, and an HTTP error are three different failures.

## Plan for Failure and Load

Address selection is not a health guarantee. With Eureka, for example, the registry learns about instances from registrations and periodic renewals, and clients obtain a registry view. There is a gap between a process becoming unreachable and a caller no longer seeing its address. With fixed discovery entries, that gap lasts until you change the configuration. A cache, a saved copy of discovered addresses, can reduce lookup work but also extend the time a stale address remains selectable.

A slow destination can hurt more than a refused connection. A refusal often fails promptly; a slow response keeps requests in flight. An *in-flight request* is one that started but hasn't finished. At 100 calls per second, if each outgoing call takes two seconds, roughly 200 outgoing calls are in flight in steady state. That's arithmetic, not a benchmark. If your application can't sustain that much concurrency, waiting work starts to pile up before any server has necessarily crashed.

```mermaid
flowchart TD
    Request["Availability request"] --> Lookup["Find an instance"]
    Lookup -->|None| NoRoute["No destination"]
    Lookup -->|Found| Call["Make a bounded HTTP call"]
    Call -->|Success| Result["Return availability"]
    Call -->|Failure or timeout| Unavailable["Report inventory unavailable"]
```

1. **Availability request** begins with **Find an instance** because the address isn't built into the outgoing call.
2. If **Find an instance** yields none, the outcome is **No destination**. There is no reason to attempt a network connection to the logical service name.
3. If **Find an instance** yields a candidate, **Make a bounded HTTP call** applies transport time limits so the caller isn't willing to wait indefinitely.
4. When **Make a bounded HTTP call** succeeds, **Return availability** passes back the result inventory supplied.
5. When **Make a bounded HTTP call** fails or times out, **Report inventory unavailable** preserves the distinction between an unknown stock state and a valid stock answer. This diagram shows a production policy; the small controller above leaves HTTP error mapping to the application.

### Wrong: Treat the Service Name as a Literal Host

This version compiles. It doesn't activate Spring Cloud LoadBalancer. `RestClient` passes `inventory` to the underlying HTTP transport as a host. It might fail name resolution, or it might succeed if the platform already provides that name through the Domain Name System (DNS). Either way, it isn't using the configured Spring Cloud candidate list.

```java
package com.example.orders;

import org.springframework.web.client.RestClient;

public final class PlainInventoryClient {

    private final RestClient client = RestClient.builder()
            .baseUrl("http://inventory") // A normal network host on this client.
            .build();

    public String availability(long orderId) {
        return client.get()
                .uri("/availability/{orderId}", orderId)
                .retrieve()
                .body(String.class);
    }
}
```

### Right: Use the Managed Builder for Logical Names

When Spring Cloud is meant to choose individual instances, request the qualified builder from Spring and build from that object. Calling `RestClient.builder()` yourself in this constructor would discard the customization. This alternative shows the constructor in isolation; `InventoryClient` already uses the same approach in the running example.

```java
package com.example.orders;

import org.springframework.cloud.client.loadbalancer.LoadBalanced;
import org.springframework.web.client.RestClient;

public final class NamedInventoryClient {

    private final RestClient client;

    public NamedInventoryClient(@LoadBalanced RestClient.Builder builder) {
        this.client = builder.baseUrl("http://inventory").build(); // Keep the interceptor.
    }

    public String availability(long orderId) {
        return client.get()
                .uri("/availability/{orderId}", orderId)
                .retrieve()
                .body(String.class);
    }
}
```

### Decide How Much Work a Failure Is Allowed to Cause

A *retry* is another attempt after an unsuccessful call. One retry can turn 100 incoming requests into as many as 200 outgoing attempts when failures are widespread. If a gateway retries and orders independently retries too, the attempts can multiply. Decide which layer owns retries, how much time it can spend, and whether repeating the operation is safe. For example, retrying a reservation after a timeout is dangerous: inventory might already have committed the reservation even though orders never received its response.

A *circuit breaker* tracks outcomes and can reject calls for a period when failures cross its configured criteria. A *bulkhead* caps how much concurrent work one dependency can occupy. They solve different problems: a circuit breaker responds to a pattern of failures, whereas a bulkhead can protect orders during the initial burst of slow calls, before enough failures have been recorded. Neither can manufacture an accurate availability answer when inventory is down.

Measure outgoing call duration, failure counts, and concurrent work. Distinguish lookup failure, transport failure, timeout, and remote HTTP status in diagnostics. Group measurements under the stable service name rather than by order ID: order IDs create an ever-growing set of metric labels. Use a trace, a record that ties together the work done for one request, when investigating an individual order.

**Key points**
- A discovered address may be stale, and round robin doesn't measure how busy the destination is.
- Use the managed builder for Spring Cloud selection; use a plain client when the platform owns that job.
- Bound waiting and concurrent work before adding retries.
- Report unknown availability as unknown, not as a stock count.

## What Spring Cloud Is NOT

```mermaid
flowchart TD
    Choice["A distributed-system problem"] -->|Platform already solves it| Platform["Use the platform feature"]
    Choice -->|Application needs a runtime behavior| Component["Add one Spring Cloud component"]
    Choice -->|Application responsibilities are unclear| Design["Fix the service design"]
```

1. **A distributed-system problem** starts the decision. Identify which behavior is missing before choosing a dependency.
2. If the **Platform already solves it**, **Use the platform feature** and avoid maintaining a second mechanism for the same job.
3. If the **Application needs a runtime behavior** the platform doesn't supply, **Add one Spring Cloud component** that addresses that gap.
4. If **Application responsibilities are unclear**, **Fix the service design**. Another network component won't tell you which service should own the work or the data.

### Not a Mandatory Stack

You don't have to deploy Eureka, Gateway, and Config together. The orders example makes a name-based call without either Gateway or Config, and its fixed candidate list doesn't require Eureka. When those addresses need to follow real deployments, change the discovery source rather than adding unrelated components. Each server you deploy has its own uptime, access controls, and upgrade burden.

### Not a Replacement for Your Platform

If Kubernetes already gives callers a stable Service name and routes traffic to its endpoints, orders can use a plain `RestClient` with that name. With a typical Kubernetes Service, DNS resolves the name to a stable service address rather than giving the Java process a list to choose from. That's a different path from the example, where Java selects a concrete instance. Add application-side selection only when you have a requirement the platform path doesn't satisfy.

### Not a Substitute for Service Design

A *service boundary* defines which application owns a responsibility and its data. If displaying one order always requires a long chain of synchronous calls to answer basic questions, adding more routing and selection tools won't remove the waiting or the dependence on those services. Decide what orders must know immediately and what can be processed later. Then choose tools that fit that decision, not tools that hide it.

**Key points**
- Use only the Spring Cloud components that solve a problem you actually have.
- Choose who owns routing and instance selection for each call path.
- Better network plumbing doesn't fix unclear ownership or unnecessary remote calls.

## Putting It All Together

Start with the availability endpoint. If the platform already provides a stable inventory endpoint, call it and measure the behavior. If orders needs to choose individual instances itself, use Spring Cloud LoadBalancer and supply it with candidates. Start with the fixed list to verify the wiring. Move to a discovery source such as Eureka when the list needs to change independently of orders deployments.

```mermaid
flowchart LR
    Need["Name the missing behavior"] --> Wire["Wire one call"]
    Wire --> Observe["Observe selection"]
    Observe --> Fail["Exercise a failure"]
    Fail --> Decide["Keep or replace the component"]
```

1. **Name the missing behavior** in concrete terms: orders needs to reach inventory without shipping new code every time an address changes.
2. **Wire one call** so one controller route reaches two candidate inventory addresses through the managed client.
3. **Observe selection** by comparing the logical host, the chosen `ServiceInstance`, and the port that handles the request.
4. **Exercise a failure** by stopping a listed instance, then by removing all candidates and restarting orders. Observe the difference between selecting a dead address and having no address to select.
5. **Keep or replace the component** according to what your deployment needs. Keep application-side selection if orders must make the choice; use platform routing if that already provides the behavior.

Then handle the next operational problem on its own merits. Add a gateway when external clients need an entry point. Add central configuration when distributing shared settings has become a burden. Add a circuit breaker when rejecting calls to an unhealthy dependency protects the rest of orders. Don't require all three to prove one route works.

The useful outcome isn't a system with more starters. It's a call path you can explain: orders starts with a stable name, a discovery source supplies candidates, a selector chooses one, and a bounded HTTP request either returns inventory's answer or gives you a failure you can diagnose.

**Key points**
- Prove one request path before adopting more infrastructure.
- Test the empty-list case separately from a stale listed address.
- Keep naming, selection, transport, and failure policy separate in code and in diagnosis.
