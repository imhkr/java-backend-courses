# HTTP Interfaces with Load Balancing

The `orders` service needs one answer before it can show a customer whether a mug is available: how many units of `MUG-42` does `inventory` have? The first implementation sends an HTTP request to `localhost:8081`, reads the JSON, and returns the count. It works as long as Inventory A is running at that address.

You start Inventory B on port `8082`. Orders keeps calling Inventory A. You stop A to see whether B can take over, and the next availability request fails. B is healthy, but nothing in Orders knows it exists.

There are two decisions tangled together in the original code: which HTTP operation to call and which running copy should receive it. You want the first decision in Java, where a method can name the operation and declare its result. You want the second made when the call runs, using a list of available addresses.

After the change, the order controller calls `inventoryClient.findStock("MUG-42")`. The method still means `GET /inventory/MUG-42`, but it no longer pins the call to port `8081`. Orders selects a destination from the addresses registered under the name `inventory`.

**A load-balanced HTTP interface is a Java interface whose methods describe HTTP requests and whose client selects a running instance of the named service for each call.**

## One Contract, Two Addresses

An HTTP contract is the agreement between the caller and the server: the method, the path, and what the response means. This lesson uses `GET /inventory/{sku}`. A known stock-keeping unit, or SKU, returns JSON with a count. An unknown SKU returns HTTP `404`. Neither rule depends on which port receives the request.

A service ID is the logical name of a service, such as `inventory`. A service instance is one running copy of that service at a reachable address. The two instances in this lesson share a service ID and an HTTP contract, but listen on different ports. Service discovery is how Orders obtains the list of addresses for that ID. For the exercise, the list lives in configuration, so you can see the selection without running a registry.

Client-side load balancing means the calling application makes the selection. Orders looks up the instances and picks one before it sends HTTP. It does not send the request to a central server and ask that server to forward it. A *proxy* in this lesson is a Java object that implements the interface and turns a method call into HTTP, not a server sitting between Orders and Inventory.

```mermaid
flowchart LR
    O["Orders"] --> P["HTTP Proxy"]
    P --> L["Client Load Balancer"]
    L --> A["Inventory A on 8081"]
    L --> B["Inventory B on 8082"]
```

1. `Orders` calls the `HTTP Proxy` with a SKU. Orders depends on a Java interface, not on the address of Inventory A or B.
2. The `HTTP Proxy` creates a request for the logical host `inventory`. Its HTTP client passes the request to the `Client Load Balancer` before attempting a connection.
3. The `Client Load Balancer` can select `Inventory A on 8081`. The HTTP client then sends the request to that address.
4. The `Client Load Balancer` can instead select `Inventory B on 8082`. The last two arrows are alternatives for a single call, not two requests sent in parallel.

The interface improves the part of the code a developer reads most often. `findStock(sku)` tells you what the call is for, while an annotated declaration tells you how it maps to HTTP. It does not make the operation local. The calling code still waits for a remote response and can fail even when its arguments are correct.

Use this design when several running copies offer the same contract and the caller should choose among them. If your deployment already gives you one stable, load-balanced endpoint, an HTTP interface backed by an ordinary HTTP client may be enough. Adding client-side selection gives Orders another list of destinations to configure, observe, and troubleshoot.

**Key points**
- The interface declares the HTTP contract; it does not list server addresses.
- Discovery supplies instances; client-side load balancing chooses one.
- A Java method call can still block or fail because it crosses a network.

## Build the Two Services

Create two Maven projects named `inventory` and `orders`. In both, use the `org.springframework.boot:spring-boot-starter-parent:4.2.0` parent, set `java.version` to `25`, add the `org.springframework.boot:spring-boot-starter-webmvc` dependency, and declare `org.springframework.boot:spring-boot-maven-plugin` under build plugins.

In `orders`, also import `org.springframework.cloud:spring-cloud-dependencies:2026.0.0` as a BOM, a dependency version list imported with type `pom` and scope `import` under `dependencyManagement`. Add `org.springframework.boot:spring-boot-starter-restclient` and `org.springframework.cloud:spring-cloud-starter-loadbalancer` without individual versions. Leave out the Eureka client for this first run: Orders will read its instance list from `application.yml`.

```mermaid
flowchart LR
    C["Caller"] --> O["Orders Controller"]
    O --> I["InventoryClient"]
    I --> R["Load-Balanced RestClient"]
    R --> S["Inventory Controller"]
```

1. `Caller` sends `GET /orders/availability/MUG-42` to the `Orders Controller`.
2. The `Orders Controller` calls `InventoryClient` with `MUG-42`. The controller does not assemble a URI.
3. The proxy for `InventoryClient` uses the `Load-Balanced RestClient` to send the declared HTTP request. The client selects an instance of `inventory`.
4. The chosen instance runs its `Inventory Controller`. It returns the stock count and an instance label, so the caller can tell which copy answered.

### Define the provider

Put `InventoryApplication.java` and `InventoryController.java` in `inventory/src/main/java/com/example/inventory`. The controller returns fixed data: both instances report seven units of `MUG-42`. The `instance` field is a diagnostic aid for the exercise, not inventory data a real caller should depend on.

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InventoryApplication {
    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}
```

```java
package com.example.inventory;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class InventoryController {
    private final String instance;

    public InventoryController(@Value("${demo.inventory.instance}") String instance) {
        this.instance = instance;
    }

    @GetMapping("/inventory/{sku}")
    public InventoryView findStock(@PathVariable("sku") String sku) {
        if (!"MUG-42".equals(sku)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        return new InventoryView(sku, 7, instance);
    }

    public record InventoryView(String sku, int available, String instance) {
    }
}
```

Put these defaults in `inventory/src/main/resources/application.yml`. You will override the port and label when you start the second copy, not build a second version of Inventory.

```yaml
server:
  port: 8081
spring:
  application:
    name: inventory
demo:
  inventory:
    instance: inventory-a
```

### Declare the consumer’s contract

Put the following Orders Java files in `orders/src/main/java/com/example/orders`. `@GetExchange` declares an outbound GET. Its `@PathVariable` binds the method argument to the `{sku}` placeholder. The return type declares how the caller wants to read a successful JSON response.

```java
package com.example.orders;

import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.service.annotation.GetExchange;

public interface InventoryClient {
    @GetExchange("/inventory/{sku}")
    InventoryAvailability findStock(@PathVariable("sku") String sku);

    record InventoryAvailability(String sku, int available, String instance) {
    }
}
```

The two records are deliberately separate. Inventory owns `InventoryView`; Orders owns `InventoryAvailability`. They agree on the JSON fields without requiring Orders to import the server project. The trade-off is that compilation alone cannot tell you when the two sides drift. A request against a running provider, like the one in this exercise, checks more than a test that substitutes a Java implementation of the interface.

### Build the proxy with the right client

`RestClient` is Spring’s synchronous HTTP client: the caller waits for the result. `RestClientAdapter` connects it to the HTTP interface machinery. `HttpServiceProxyFactory` creates the object that implements `InventoryClient`. Mark the builder with `@LoadBalanced` so Spring Cloud installs the HTTP request interceptor that selects a destination.

```java
package com.example.orders;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.cloud.client.loadbalancer.LoadBalanced;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.support.RestClientAdapter;
import org.springframework.web.service.invoker.HttpServiceProxyFactory;

@Configuration(proxyBeanMethods = false)
public class InventoryClientConfiguration {
    @Bean(destroyMethod = "close")
    HttpClient inventoryTransport() {
        return HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(300))
                .build();
    }

    @Bean
    @LoadBalanced // Spring Cloud adds instance selection to this builder.
    RestClient.Builder inventoryRestClientBuilder(HttpClient inventoryTransport) {
        var requestFactory = new JdkClientHttpRequestFactory(inventoryTransport);
        requestFactory.setReadTimeout(Duration.ofMillis(800));
        return RestClient.builder().requestFactory(requestFactory);
    }

    @Bean
    InventoryClient inventoryClient(@LoadBalanced RestClient.Builder builder) {
        RestClient restClient = builder.clone()
                .baseUrl("http://inventory") // Use the service ID, not a replica address.
                .build();

        return HttpServiceProxyFactory.builderFor(RestClientAdapter.create(restClient))
                .build()
                .createClient(InventoryClient.class);
    }
}
```

At the injection point, `@LoadBalanced` also qualifies which builder Spring should supply. Cloning it lets this bean set an inventory-specific base URL without changing the original builder. Build the proxy once and reuse it. Creating a fresh transport on each controller call would give up connection reuse and add work precisely when traffic is highest.

This example starts with the framework’s `RestClient.builder()` so the transport settings and load-balancing wiring are visible. It does not automatically inherit customizations from Boot’s auto-configured builder. If your project uses those customizations for tracing or other shared behavior, make sure the builder you actually use for this proxy receives them before you build the client.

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

```java
package com.example.orders;

import com.example.orders.InventoryClient.InventoryAvailability;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class OrderAvailabilityController {
    private final InventoryClient inventoryClient;

    public OrderAvailabilityController(InventoryClient inventoryClient) {
        this.inventoryClient = inventoryClient;
    }

    @GetMapping("/orders/availability/{sku}")
    public InventoryAvailability availability(@PathVariable("sku") String sku) {
        try {
            return inventoryClient.findStock(sku);
        } catch (HttpClientErrorException.NotFound failure) {
            // Translate the provider's unknown-SKU response at the Orders boundary.
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Unknown SKU", failure);
        }
    }
}
```

In this small contract, Orders translates the provider’s `404` into its own `404`. It does not translate connection failures into missing stock. In a real service, watch for another possible source of `404`: a wrongly deployed provider may not have the route at all. That deployment error needs investigation, not a business conclusion.

Put the local address list in `orders/src/main/resources/application.yml`. The `inventory` key must match the host in `http://inventory`. The list is static: shutting down a replica does not remove its address. Disable the load balancer’s cache and retries for this exercise so neither complicates the selection you are trying to observe.

```yaml
server:
  port: 8080
spring:
  application:
    name: orders
  cloud:
    discovery:
      client:
        simple:
          instances:
            inventory:
              - uri: http://localhost:8081
              - uri: http://localhost:8082
    loadbalancer:
      cache:
        enabled: false
      retry:
        enabled: false
```

**Key points**
- An outbound `@GetExchange` method describes the call; a server-side `@GetMapping` handles it.
- Build the interface proxy with a Spring-managed `@LoadBalanced` builder.
- Configure replica addresses outside the interface and reuse the client and transport.

## Under the Hood

When you write `inventoryClient.findStock(sku)`, two separate mechanisms are involved. Spring Framework turns the annotated Java call into an HTTP exchange. Spring Cloud changes where the request goes. They meet in the HTTP client, not in the controller and not in the interface declaration.

```mermaid
sequenceDiagram
    participant O as Orders
    participant P as HTTP Proxy
    participant R as RestClient
    participant L as Load Balancer
    participant I as Inventory B
    O->>P: findStock MUG-42
    P->>R: Build inventory GET
    R->>L: Intercept logical request
    L->>R: Continue with port 8082
    R->>I: GET /inventory/MUG-42
    I-->>R: 200 with JSON
    R-->>P: InventoryAvailability
    P-->>O: InventoryAvailability
```

1. `Orders` invokes `findStock` on the `HTTP Proxy` with the actual argument `MUG-42`.
2. The `HTTP Proxy` uses the method’s GET declaration and path binding to ask `RestClient` to build the inventory request.
3. `RestClient` hands the logical request to the `Load Balancer` through a request interceptor. No connection to a host named `inventory` has been attempted.
4. The `Load Balancer` picks `Inventory B` for this call and invokes the rest of the `RestClient` execution chain with the selected address. This is a continuation of the request, not a response returning from the network.
5. `RestClient`, through its configured transport, sends `GET /inventory/MUG-42` to `Inventory B` on port `8082`.
6. `Inventory B` handles the path and sends HTTP `200` with a JSON body. The body includes `inventory-b` because that is the copy that ran the controller.
7. `RestClient` checks the status and reads the body into `InventoryAvailability`, which its adapter returns to the `HTTP Proxy`.
8. The `HTTP Proxy` returns `InventoryAvailability` to `Orders` as the Java method result. If the exchange raises an exception instead, it propagates to the caller rather than returning a record.

### What is built at startup

Spring creates the transport and the `RestClient.Builder` as beans. Spring Cloud post-processes the builder marked with `@LoadBalanced` and installs a `ClientHttpRequestInterceptor`. This interface lets code inspect or wrap a request and then continue its execution. Installing the interceptor on the builder matters: the resulting `RestClient` knows to run it before reaching the transport.

After the builder is ready, `inventoryClient(...)` constructs `RestClient`, wraps it with `RestClientAdapter`, and calls `HttpServiceProxyFactory.createClient`. The factory inspects the interface’s exchange methods, including annotations composed from `@HttpExchange` such as `@GetExchange`. For each method it prepares an `HttpServiceMethod`, which holds the request metadata and how to handle the return type. The proxy uses a map keyed by the Java `Method` to find the handler for an invocation.

Calling `createClient` does not send a test request, expand a SKU, or choose a replica. At startup there is no method argument to expand, and a destination chosen then could be gone by the time traffic arrives. The proxy is reused; the request and the destination are determined per call.

### What runs for one call

The proxy dispatches to the prepared method handler. The handler binds `MUG-42` as a path variable and prepares `HttpRequestValues`, a representation of the outgoing request: method, URI information, and any headers or body the contract supplies. For this return type, `RestClientAdapter.exchangeForBody` uses `RestClient` to execute the exchange and read a typed body. Applying the base URL gives the request a logical URI of `http://inventory/inventory/MUG-42`. The first `inventory` names the service. The second is part of the HTTP route.

The interceptor reads the URI host and passes `inventory` to Spring Cloud’s blocking load balancer. `BlockingLoadBalancerClient` uses `LoadBalancerClientFactory` to obtain the selection policy for that service ID. The factory keeps service-specific configuration in named child application contexts, which are created on demand by default. That is distinct from creating the HTTP proxy; the first selection can have setup work that later selections do not.

A `ServiceInstanceListSupplier` supplies the candidate `ServiceInstance` objects. In the lab, discovery gets the two addresses from local configuration. The default `RoundRobinLoadBalancer` uses a counter to step through candidates when there is more than one. The counter is local to the calling process. It does not count all Orders traffic across all replicas, and it does not measure how busy Inventory A and B are. Don’t assume which replica gets the first call or infer selection order from the order concurrent responses arrive.

Once there is a choice, the load-balancing code reconstructs the request URI using the selected instance. In the diagram that means `http://localhost:8082/inventory/MUG-42`. The route and the bound SKU are unchanged. This is an in-process change to the outgoing request, not an HTTP redirect. The JDK transport connects to the selected address or uses a suitable existing connection.

The Orders servlet request thread waits while that happens. The JDK HTTP client can do its own I/O work on other threads, but that does not make `findStock` asynchronous to its caller. On the way back, `RestClient` applies its status handling. On success it uses an `HttpMessageConverter` to read the JSON into the declared record. On an error such as `404`, it raises a response exception instead of trying to turn the error body into an inventory result.

### See It Yourself

Start the two Inventory copies in separate terminals. Run the first command from the `inventory` project in terminal one. Run the second command from the same project in terminal two.

```bash
mvn spring-boot:run
```

```bash
mvn spring-boot:run \
  -Dspring-boot.run.arguments="--server.port=8082 --demo.inventory.instance=inventory-b"
```

From the `orders` project in a third terminal, start Orders and then send requests from another shell.

```bash
mvn spring-boot:run
```

```bash
for attempt in 1 2 3 4; do
  curl --fail --silent --show-error \
    http://localhost:8080/orders/availability/MUG-42
  printf '\n'
done
```

With both copies running and this fixed list, the sequential calls show both `inventory-a` and `inventory-b`, each reporting seven units. To watch the decision rather than infer it from JSON, attach your debugger to Orders and set a breakpoint in `BlockingLoadBalancerClient.choose`. Inspect the service ID and the chosen instance’s port. Then set a breakpoint in `InventoryController.findStock` on the provider to check that it gets `MUG-42`, not a service name or an address.

**Key points**
- Startup builds method handlers and installs the interceptor; runtime binds arguments and chooses an instance.
- Selection uses the logical URI host, then the transport sends to the selected physical address.
- Round robin distributes selections, not work, and the servlet caller still waits.

## Failure and Load

Diagnose a failed call by asking how far it got. Finding no instance is different from finding an instance that cannot accept a connection. Receiving an HTTP `404` is different again: a server answered and supplied a status. These failures can look identical if all you record is that the Orders endpoint returned an error.

```mermaid
flowchart TD
    Q["Availability call"] --> D{"Instance selected?"}
    D -->|No| N["Selection failure"]
    D -->|Yes| H{"HTTP response received?"}
    H -->|No| T["Transport failure"]
    H -->|Yes| R["Inspect status and body"]
```

1. An `Availability call` begins by asking `Instance selected?` before any request can go to Inventory.
2. The `No` branch leads to `Selection failure`. Check the service ID and the discovered address list; there is no downstream HTTP status to inspect.
3. The `Yes` branch proceeds to `HTTP response received?`. A selected address is a destination, not proof that a process is accepting connections there.
4. The `No` branch leads to `Transport failure`. A refused connection or a timeout before a response are examples. Investigate the selected address and the network path.
5. The `Yes` branch leads to `Inspect status and body`. A `404` can indicate an unknown SKU in this contract; even a `200` is unusable if its body cannot be read as the declared type.

### A proxy without a load balancer

The following code compiles and creates an HTTP interface proxy. It still does not select an instance. `RestClient.builder()` called here creates a plain builder outside the Spring-managed load-balancing configuration.

```java
package com.example.orders;

import org.springframework.web.client.RestClient;
import org.springframework.web.client.support.RestClientAdapter;
import org.springframework.web.service.invoker.HttpServiceProxyFactory;

public final class WrongInventoryWiring {
    private WrongInventoryWiring() {
    }

    public static InventoryClient usingPlainBuilder() {
        RestClient client = RestClient.builder()
                .baseUrl("http://inventory") // This host goes to ordinary name resolution.
                .build();
        return HttpServiceProxyFactory.builderFor(RestClientAdapter.create(client))
                .build()
                .createClient(InventoryClient.class);
    }
}
```

On a machine where `inventory` is not a resolvable hostname, this call fails during name resolution. If the hostname does resolve, the call may work and hide the wiring error: Spring Cloud still did not choose the destination. The right wiring is the `inventoryClient` bean shown earlier, which consumes the qualified, Spring-managed builder. Hard-coding port `8081` on the plain client only swaps the name-resolution problem for a dependency on one process.

### Reproduce distinct failures

With both copies running, request an unknown SKU. Orders deliberately returns `404` because the provider responded with that status. Next, stop Inventory B and repeat the known-SKU request several times. Since the configured list still contains B, calls selected for B can fail while calls selected for A still succeed.

```bash
curl --include http://localhost:8080/orders/availability/UNKNOWN-SKU

# Stop Inventory B before running these requests.
for attempt in 1 2 3 4; do
  curl --include --max-time 2 \
    http://localhost:8080/orders/availability/MUG-42
done
```

To reproduce a selection failure instead, change the discovery list’s `inventory` key to `inventory-typo` and restart Orders. Leave `http://inventory` unchanged in Java. Both providers can be healthy and the call will still fail: the requested service ID has no candidates. Restore the key before continuing. The controller in this lab only maps the known `404` case; it does not promise a particular public error response for every infrastructure failure.

### Budget for waiting

The example gives the JDK client a 300 ms connect timeout and Spring’s request factory an 800 ms read timeout. The connect timeout concerns establishing a new connection; it does not limit the rest of the request or apply to a reused connection. The read timeout is a transport setting, not an end-to-end deadline for the Orders endpoint. Choose budgets based on what the caller can afford to wait, not on what makes an isolated test pass.

If Orders starts 100 inventory calls per second and each spends roughly 800 ms waiting, about 80 calls can be in flight at once in steady state. That is arithmetic, not a benchmark. Those calls still consume memory and upstream capacity, even if waiting for them is cheap. An interface returning a record does not show that cost at the call site, so be especially careful about calling it inside a loop over order lines.

Round robin is a reasonable starting policy when replicas have comparable capacity and requests have comparable costs. It cannot know that Inventory B is stalled on its database. It may keep selecting B until the candidate list changes. Retries can add more traffic to an already overloaded service, so leave them off while you establish what one failed call costs and decide which failures the caller should handle.

**Key points**
- Separate selection failures, transport failures, and responses with error statuses.
- A discovered address is not a guarantee that its instance is ready or reachable.
- Transport timeouts, capacity limits, and retry decisions are separate from the interface contract.

## What a Load-Balanced HTTP Interface Is NOT

```mermaid
flowchart LR
    O["Orders"] --> P["HTTP Proxy"]
    P --> L["Client Load Balancer"]
    L -->|reads candidates| D["Discovery"]
    L -->|selects one target| I["Inventory"]
    P -->|reports failure| O
```

1. `Orders` invokes the `HTTP Proxy` to request an inventory operation.
2. The `HTTP Proxy` uses a client wired to the `Client Load Balancer`. The proxy itself does not maintain the list of running instances.
3. The `Client Load Balancer` reads candidates supplied through `Discovery`. That is how it obtains possible destinations, not how the HTTP request reaches them.
4. The `Client Load Balancer` selects one target in `Inventory`. The configured HTTP transport, not the selection policy, sends the request there.
5. If the exchange fails, the `HTTP Proxy` reports failure back to `Orders`. Orders must decide what that failure means for its own caller.

### A service registry

A registry records service instances so clients can find them. The HTTP interface does not register Inventory, poll for membership changes, or remove an unhealthy copy. This lab works without a registry because the local configuration supplies the two addresses. In a changing deployment, a registry-backed list can update without rebuilding Orders, but a caller’s view can still lag instance changes.

### A gateway or shared load balancer

A gateway is a server that receives network requests and forwards them to other services. Here, Orders chooses the destination inside its own process and opens a connection to Inventory. That assumes Orders can reach the instance addresses it is given. If the deployment exposes only one gateway or infrastructure endpoint and deliberately hides individual replicas, use the interface against that endpoint without adding a second, unnecessary selection step.

### A resilience policy

A resilience policy decides what to do when a dependency is slow or fails: stop waiting, decline new work, retry where appropriate, or return a deliberate alternative. Picking Inventory B rather than A is not such a policy. In particular, returning zero after a timeout would claim you know the stock count when you actually know only that Inventory did not answer in time.

**Key points**
- Discovery supplies addresses; the interface neither registers nor monitors replicas.
- Client-side selection keeps the network call on the direct Orders-to-Inventory path.
- Failure behavior belongs to the caller’s policy, not to the existence of an interface.

## Putting It All Together

Once the local exercise works, switch the source of instance addresses without changing `InventoryClient`, its controller, or its base URL. With Eureka, a service registry, both Inventory copies register under `inventory`, and Orders gets its instance view from Eureka. The load balancer still chooses locally, and the HTTP client still calls the chosen replica directly.

```mermaid
flowchart LR
    A["Inventory A"] -->|registers| E["Eureka"]
    B["Inventory B"] -->|registers| E
    O["Orders"] -->|reads registry| E
    O -->|sends selected HTTP request| B
```

1. `Inventory A` registers its service ID and address with `Eureka`.
2. `Inventory B` registers with `Eureka` under the same service ID and with its own address.
3. `Orders` reads the `Eureka` registry and maintains a local view. The arrow does not mean every `findStock` invocation sends a new HTTP request to Eureka.
4. `Orders` selects `Inventory B` in this example and sends the HTTP request to B. The registry is not in the path of the stock response.

For a registry running locally on port `8761`, add `org.springframework.cloud:spring-cloud-starter-netflix-eureka-client` to both projects, and import the Spring Cloud BOM in `inventory` as well. Keep `spring.application.name: inventory` on both Inventory copies. Remove the static `spring.cloud.discovery.client.simple.instances` entries from Orders. Then merge this registry address into each project’s `application.yml`; `defaultZone` uses that exact spelling.

```yaml
eureka:
  client:
    service-url:
      defaultZone: http://localhost:8761/eureka/
```

Wait until Eureka lists both Inventory copies and Orders has refreshed its registry view before expecting both to receive traffic. In deployment, check the advertised addresses from the Orders environment, not just from your laptop. An instance can appear in the registry with an address that Orders cannot reach. Also account for stale entries during a rollout: a stopped instance may remain in the caller’s view for a time, so keep the timeout and failure handling even after replacing the static list.

Keep the original checks when you switch discovery sources. Call a known SKU enough times to see both replicas. Call an unknown SKU to verify that the contract still returns `404`. Finally, take one replica away and distinguish a stale-address transport failure from an empty instance list. Those checks answer three different questions: whether the contract works, whether discovery supplies usable destinations, and whether Orders behaves sensibly when a destination disappears.

**Key points**
- Keep `http://inventory` and the HTTP interface unchanged when moving from local configuration to Eureka.
- Verify the contract, replica selection, and failure behavior independently.
- The interface makes the call easier to read; discovery, transport, and failure handling still need explicit decisions.
