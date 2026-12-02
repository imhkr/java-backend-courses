# Client-Side Load Balancing

The order service needs the price of `SKU-42` before it can show a quote. In development it calls `http://localhost:8081/prices/SKU-42`. That works until you run a second catalog process on port `8082`. The order service still sends every request to `8081`. If that process stops, quotes fail even though the other process can answer.

Both catalog processes already register with Eureka. Eureka is a service registry: it records which running copies of a service have registered and how to reach them. Each copy is a *service instance*. The order service can look up the service ID `catalog-service` and get two candidate addresses. But a list of addresses does not tell an HTTP client which address to call.

Change the order service to request `http://catalog-service/prices/SKU-42` through a specially configured `RestClient`, Spring’s synchronous HTTP client. Now the order service picks a catalog instance before it sends each request. The catalog processes do not have to know about each other.

The new URL removes a fixed port from the caller’s configuration. It does not remove network failures. The caller can pick an address from an outdated list, and the catalog process at that address can stop between selection and connection. Knowing where selection ends and HTTP begins makes those failures easier to diagnose.

**Client-side load balancing is when the caller selects one service instance from a list of candidates and sends the request to that instance’s address.**

## From a Service Name to an Address

The URL `http://catalog-service/prices/SKU-42` has the same shape as an ordinary HTTP URL. The difference is in the client configuration: the order service treats `catalog-service` as a service ID, not as the hostname to connect to. After selection, it uses the chosen instance’s host and port while keeping the requested path.

```mermaid
flowchart LR
    Order["Order service"] --> Choice["Spring Cloud LoadBalancer"]
    Choice --> View["Local Eureka registry view"]
    View --> Choice
    Choice --> First["Catalog on port 8081"]
    Choice --> Second["Catalog on port 8082"]
```
1. The **Order service** hands a request for `catalog-service` to **Spring Cloud LoadBalancer**, the library that selects an instance inside the caller.
2. **Spring Cloud LoadBalancer** asks for candidates from the **Local Eureka registry view**, the caller’s in-memory copy of registry data.
3. The **Local Eureka registry view** supplies the candidate addresses it currently knows. That lookup does not require an HTTP call to the Eureka server for each quote.
4. **Spring Cloud LoadBalancer** can select **Catalog on port 8081**, in which case the order service sends HTTP there.
5. It can instead select **Catalog on port 8082**. Those two outgoing arrows are alternatives for one request, not two copies of the request.

The default selection policy is *round robin*: given a stable, nonempty list, consecutive selections in one caller process cycle through its entries. If the list is `[8081, 8082]`, the caller might choose `8082`, then `8081`, then `8082`. Do not depend on which entry it picks first.

Round robin balances the number of selections, not the work they create. If a request to `8081` takes two seconds and a request to `8082` takes twenty milliseconds, each selection still counts as one turn. The policy does not inspect CPU use, response times, or requests already in progress.

**Key points**
- Eureka supplies candidate addresses; the caller chooses one.
- The logical URL still identifies a specific HTTP resource.
- Round robin rotates through the available list without measuring server load.

## Wire the Order Service

Use two applications: a catalog provider that serves prices and an order caller that requests them. This example assumes a Eureka server is already running at `http://localhost:8761/eureka/`. Use Spring Boot `4.2.0` and import the Spring Cloud `2026.0.0` release-train dependency BOM in both builds. A BOM is dependency metadata that lets you omit individual versions for the libraries it manages.

```mermaid
flowchart LR
    Request["GET /quotes/SKU-42"] --> Controller["OrderQuotesController"]
    Controller --> Client["CatalogPriceClient"]
    Client --> Builder["RestClient built from catalogRestClientBuilder"]
    Builder --> Route["GET /prices/SKU-42 on one instance"]
```
1. **GET /quotes/SKU-42** enters the order application and is routed to **OrderQuotesController**.
2. **OrderQuotesController** passes the requested SKU to **CatalogPriceClient**, keeping the catalog URL out of the controller.
3. **CatalogPriceClient** makes the call using the **RestClient built from catalogRestClientBuilder**. The named builder is configured to interpret the host as a service ID.
4. That client sends **GET /prices/SKU-42 on one instance** after address selection. On success, the order controller uses the catalog’s text body as its own response body. It does not forward the catalog’s status or headers.

### Run two instances of the provider

The catalog application needs `org.springframework.boot:spring-boot-starter-webmvc` and `org.springframework.cloud:spring-cloud-starter-netflix-eureka-client`. The example response is plain text so you can see the selected port without adding a shared response class. The price and SKU handling are deliberately fixed for the demo.

```java
package com.example.catalog;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class CatalogApplication {

    private final int port;

    public CatalogApplication(@Value("${server.port}") int port) {
        this.port = port;
    }

    public static void main(String[] args) {
        SpringApplication.run(CatalogApplication.class, args);
    }

    @GetMapping(value = "/prices/{sku}", produces = MediaType.TEXT_PLAIN_VALUE)
    public String price(@PathVariable("sku") String sku) {
        return "%s: 1299 cents (catalog port %d)".formatted(sku, port);
    }
}
```

Put this in the catalog application’s `application.yml`. Use an explicit port for each process; the response prints the configured port, so this example does not use `server.port: 0` to allocate one dynamically.

```yaml
spring:
  application:
    name: catalog-service

server:
  port: 8081

eureka:
  client:
    service-url:
      defaultZone: "http://localhost:8761/eureka/"
  instance:
    instance-id: "${spring.application.name}:${server.port}"
```

`spring.application.name` gives both catalog processes the same service ID. `eureka.instance.instance-id` distinguishes their registration records. The second process overrides `server.port` to `8082`, so it gets its own instance ID and listens on a different port.

### Give the caller a load-balanced builder

The order application needs `org.springframework.boot:spring-boot-starter-webmvc`, `org.springframework.boot:spring-boot-starter-restclient`, `org.springframework.cloud:spring-cloud-starter-netflix-eureka-client`, and `org.springframework.cloud:spring-cloud-starter-loadbalancer`. Declare the load-balancer starter explicitly in the caller: discovering catalog instances and installing an HTTP request interceptor are different jobs. An interceptor is code that runs around an HTTP client call before it reaches the underlying transport.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.restclient.autoconfigure.RestClientBuilderConfigurer;
import org.springframework.cloud.client.loadbalancer.LoadBalanced;
import org.springframework.context.annotation.Bean;
import org.springframework.web.client.RestClient;

@SpringBootApplication
public class OrderApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }

    @Bean
    @LoadBalanced // Install service-instance selection for requests from this builder.
    RestClient.Builder catalogRestClientBuilder(RestClientBuilderConfigurer configurer) {
        return configurer.configure(RestClient.builder());
    }
}
```

A bean is an object managed by Spring. The annotation on this bean marks the builder for Spring Cloud’s load-balancer customization. It also acts as a qualifier: an injection point marked `@LoadBalanced` asks for a matching bean, not just any `RestClient.Builder`. Boot’s `RestClientBuilderConfigurer` applies Boot’s client configuration to the builder you create instead of making you start from bare Framework defaults.

```java
package com.example.orders;

import org.springframework.cloud.client.loadbalancer.LoadBalanced;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class CatalogPriceClient {

    private final RestClient restClient;

    public CatalogPriceClient(@LoadBalanced RestClient.Builder builder) {
        this.restClient = builder.baseUrl("http://catalog-service").build();
    }

    public String price(String sku) {
        return restClient.get()
                .uri("/prices/{sku}", sku)
                .retrieve()
                .body(String.class);
    }
}
```

```java
package com.example.orders;

import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderQuotesController {

    private final CatalogPriceClient catalogPriceClient;

    public OrderQuotesController(CatalogPriceClient catalogPriceClient) {
        this.catalogPriceClient = catalogPriceClient;
    }

    @GetMapping(value = "/quotes/{sku}", produces = MediaType.TEXT_PLAIN_VALUE)
    public String quote(@PathVariable("sku") String sku) {
        return catalogPriceClient.price(sku);
    }
}
```

Use a separate `application.yml` for the order application. For this demo it needs to fetch registrations, but no other application needs to discover it, so it does not register itself. Disable the additional Spring Cloud LoadBalancer list cache because the Eureka client already maintains a local registry copy. Set explicit connection and read timeouts so the demo has a bounded wait for each of those phases; they are not a total deadline for the quote.

```yaml
spring:
  application:
    name: order-service
  cloud:
    loadbalancer:
      cache:
        enabled: false
  http:
    clients:
      connect-timeout: 1s
      read-timeout: 2s

server:
  port: 8080

eureka:
  client:
    register-with-eureka: false
    service-url:
      defaultZone: "http://localhost:8761/eureka/"
```

The `@LoadBalanced` builder is for internal service IDs. A client for a public URL, such as a payment provider’s HTTPS endpoint, should use a plain builder. That client needs to connect to the hostname in the URL, not ask Eureka to find a service with that name.

**Key points**
- Give every replica the same service ID and a distinct registration instance ID.
- Put `@LoadBalanced` on the managed builder and use it to qualify injection.
- Build the `RestClient` once; choose the catalog instance on each request.

## Under the Hood

At startup, Spring Cloud’s load-balancer auto-configuration identifies the managed `RestClient.Builder` marked `@LoadBalanced` and configures request interception. `CatalogPriceClient` builds a `RestClient` from that builder. Building it stores the base URL and client configuration; it does not choose a host, contact catalog, or pin the client to the first instance it finds.

Separately, the Eureka client fetches registry data at startup and refreshes its local copy in the background. The application can therefore handle a quote on a web request thread without making that thread wait for a fresh registry download on each call. “Local” does not mean “current”: the copy represents what the Eureka client knew after its most recent successful update.

On the first call to a service ID, `LoadBalancerClientFactory` normally initializes a Spring child application context for that service. A child context is a container with its own beans that can also use beans from its parent. This keeps the selection policy and candidate supplier for `catalog-service` separate from those for any other service ID. The factory reuses that context on later calls. The first call can pay an initialization cost that later calls do not.

```mermaid
sequenceDiagram
    participant Client as RestClient
    participant Interceptor as LB interceptor
    participant Blocking as BlockingLoadBalancerClient
    participant Picker as Round robin
    participant Supplier as Candidate supplier and discovery integration
    participant Registry as Eureka view
    participant Execution as Request execution and HTTP transport
    participant Catalog as Catalog
    Client->>Interceptor: Execute logical request
    Interceptor->>Blocking: Execute request for catalog-service
    Blocking->>Picker: Choose an instance
    Picker->>Supplier: Get candidates
    Supplier->>Registry: Read known registrations
    Registry-->>Supplier: Return registration data
    Supplier-->>Picker: Supply ServiceInstance list
    Picker-->>Blocking: Emit selection response containing the instance
    Blocking->>Execution: Run request callback with selected instance
    Execution->>Catalog: Send HTTP to reconstructed URI
    Catalog-->>Execution: Return HTTP response
    Execution-->>Blocking: Return client response
    Blocking-->>Interceptor: Return client response
    Interceptor-->>Client: Return response
```
1. **RestClient** sends the logical request into the **LB interceptor** chain when the call executes. The URL has `catalog-service` as its host.
2. **LB interceptor** extracts that host as the service ID and delegates execution to **BlockingLoadBalancerClient**, which calls the per-service **Round robin** policy.
3. **Round robin** asks its candidate supplier for the list. On the Eureka-backed path, Spring Cloud’s discovery integration reads the **Eureka view**.
4. The discovery integration exposes the eligible registrations as a list of `ServiceInstance` objects. Each object describes an addressing record, not an open connection.
5. **Round robin** emits a selection response. **BlockingLoadBalancerClient** waits for it and extracts the selected `ServiceInstance`. If no instance is selected, the blocking execution path throws an `IllegalStateException` before running the request callback.
6. With an instance selected, **BlockingLoadBalancerClient** runs the request callback. Request execution uses a URI reconstructed for that instance, and the transport sends an ordinary HTTP request for `/prices/SKU-42`.
7. **Catalog** returns an HTTP response through the transport. The client response is passed back through **BlockingLoadBalancerClient** and **LB interceptor**; no response bytes pass through the Eureka server.
8. **RestClient** applies its status handling and, on success, reads the text body as a `String`.

### What actually advances the rotation

`RoundRobinLoadBalancer` obtains candidates from a `ServiceInstanceListSupplier`. Spring Cloud’s discovery integration connects that supplier to Eureka’s local registry data. The supplier answers “which instances are candidates for this service ID?” The load balancer answers “which one do I select from this list?” Those separate responsibilities let the selection policy operate on a list without implementing the Eureka protocol itself.

For a list with more than one entry, `RoundRobinLoadBalancer` advances an atomic position and uses the position modulo the list size to index the list. An atomic position can be updated by concurrent callers without two updates overwriting each other. It is neither a request queue nor a measure of how busy an instance is. The starting position does not promise that the first registration gets the first request. If the list shrinks or changes order, the next index applies to the new list, not the old one.

`BlockingLoadBalancerClient` bridges the selection API to the synchronous HTTP path. The order application’s request thread waits for the selection and the HTTP response; the abstraction does not turn `RestClient` into a nonblocking HTTP client. Meanwhile, Eureka’s periodic registry refresh is separate from that request thread. A refresh can change the candidates for a later request, but it cannot move a request that already has an address.

Once an instance is chosen, the load-balancer path reconstructs the URI using that instance’s address. The underlying HTTP client then handles the usual connection work, including resolving the actual host if necessary and using a pooled connection if its transport has one available for that destination. Selection happens per request, not per TCP connection. Picking `8082` does not mean opening a new connection to it on every turn.

An empty list fails before the catalog transport is called; in the blocking load-balancer path, selection with no instance results in an `IllegalStateException`. A stale but nonempty list gets further: the client can construct a URI and then fail to connect or wait for a response. Distinguish these cases when debugging. The first asks why the caller has no candidates; the second asks why the chosen address could not serve the request.

### See It Yourself

In the order application, set breakpoints in `org.springframework.cloud.loadbalancer.blocking.client.BlockingLoadBalancerClient.choose` and in `org.springframework.cloud.loadbalancer.core.RoundRobinLoadBalancer.getInstanceResponse`, the private method that receives the supplied candidate list. (`RoundRobinLoadBalancer.choose` only returns a lazy `Mono`, so the list is not available yet when that method is entered.) Send a quote request and inspect the service ID at the first breakpoint and the candidate list during selection at the second. Resume and compare the selected instance’s port with the port printed in the response. Repeat once both candidates are visible. You should see the same service ID at the call site and a different selected port on consecutive calls while the two-entry list stays stable.

**Key points**
- Startup wires the interceptor; the first use normally initializes per-service selection infrastructure.
- Each load-balanced call asks for candidates. The catalog HTTP call proceeds only if an instance is selected.
- An empty candidate list and a failed connection happen at different stages.

## Where It Fails in Production

The most useful diagnostic question is not “Is load balancing working?” It is “Where did the request stop?” A plain client skips load-balancer selection and treats `catalog-service` as a hostname. A misconfigured load-balanced client can reach selection but ask for the wrong service ID. If no instance is selected, no catalog HTTP request is sent. If an address is selected, the connection or response read can still fail.

```mermaid
flowchart TD
    Start["Quote request"] --> Config{"Is the catalog client load-balanced?"}
    Config -->|No| Plain["Inspect builder configuration and ordinary hostname resolution"]
    Config -->|Yes| Select["Instance selection"]
    Select -->|No candidates| Empty["Inspect caller registry view"]
    Select -->|Address selected| HTTP["Call selected catalog address"]
    HTTP -->|Connection or read failure| Network["Inspect address and timing"]
    HTTP -->|Response received| Status["Inspect HTTP status"]
```
1. For a **Quote request**, first check whether the catalog client is load-balanced. A load-balanced client enters **Instance selection** before sending HTTP; a plain client uses ordinary hostname resolution instead.
2. If **Instance selection** has **No candidates**, **Inspect caller registry view**: verify the requested service ID and what registrations that particular caller has fetched.
3. If there is an **Address selected**, **Call selected catalog address** is the next step. Selection succeeded even if HTTP later fails.
4. On **Connection or read failure**, **Inspect address and timing**: distinguish a bad or unreachable advertised host and port from a catalog that connected but did not answer in time.
5. If a **Response received** reaches the caller, **Inspect HTTP status**. A catalog error status is an HTTP response, not evidence that the registry lookup failed.

### Wrong client, right URL shape

This version looks up a service ID in the source code but never configures the client to interpret it as one. It is valid Java and can even appear to work in an environment where DNS resolves `catalog-service`; if so, it is using that environment’s DNS path, not picking a Eureka instance in the order process.

```java
package com.example.orders;

import org.springframework.web.client.RestClient;

public class PlainCatalogPriceClient {

    private final RestClient restClient;

    public PlainCatalogPriceClient() {
        this.restClient = RestClient.create("http://catalog-service"); // Uses ordinary host resolution.
    }

    public String price(String sku) {
        return restClient.get()
                .uri("/prices/{sku}", sku)
                .retrieve()
                .body(String.class);
    }
}
```

The correct version is `CatalogPriceClient` from the wiring section: it builds from the injected `@LoadBalanced RestClient.Builder`. Putting the annotation on a field or parameter alone does not configure an independently created `RestClient`. Conversely, do not use that load-balanced builder for arbitrary Internet hosts: a host that belongs in DNS would instead be treated as an internal service ID.

### A registered address can still be wrong

If an instance advertises an address that the caller cannot reach, round robin can produce a pattern of alternating success and failure in a quiet demo. For example, a container that advertises `localhost` tells the caller to connect to the caller’s own loopback interface. That address is not the catalog container’s address. Check the host and port associated with the selected instance, then check reachability from the caller’s network. A successful request from your laptop only proves reachability from your laptop.

Registrations can also outlive the process they describe. Suppose the `8081` process is killed abruptly after both copies have registered. Eureka can still list it, and the caller can still have it in its local view. Do not expect one connection failure to remove that process from the next round. Selection here is based on registry data, not on the result of the previous catalog request. During a deployment, allow for the interval in which some callers still have the old address.

### Even rotation is not even work

Imagine that port `8081` is waiting on a slow database query while port `8082` is answering normally. Round robin keeps choosing both while both remain candidates. New calls can accumulate on the slow instance, and synchronous order requests continue to occupy execution capacity while they wait. That can spread a catalog slowdown into the order service even though the order service has no database problem of its own.

Use connection and read timeouts that fit the caller’s latency budget. Track request duration and failures by destination service, and make the selected address available in diagnostic logs when you need to isolate a bad instance. Avoid recording a separate permanent metrics series for every short-lived instance ID. For failures presented to users, translate expected dependency failures at the order API boundary rather than returning raw registry or transport exceptions.

A retry is another attempt, not a feature implied by round robin. If you later add retries, account for the additional time and traffic during a catalog slowdown. Before retrying a write, establish whether repeating it is safe: the first request may have changed state even if the caller never received its response.

**Key points**
- An address in Eureka is not proof that the caller can reach it.
- Diagnose no candidates, transport failures, and HTTP errors separately.
- Round robin and timeouts do different jobs; neither guarantees a successful response.

## What Client-Side Load Balancing Is NOT

```mermaid
flowchart LR
    Caller["Order service"] -->|Request selection for service ID| Picker["In-process selector"]
    Picker -->|Read registry data via candidate supplier| View["Local registry view"]
    View -->|Supply registration data via candidate supplier| Picker
    Picker -->|Return selected address| Caller
    Caller -->|Send HTTP| Catalog["Selected catalog instance"]
```
1. The **Order service** asks the **In-process selector** to pick an address for the logical service ID.
2. The **In-process selector** obtains candidates through its supplier, which uses the **Local registry view**. The quote request itself does not go to the registry.
3. The **In-process selector** returns an address to the **Order service**. Selection does not report whether the address will answer.
4. The **Order service** sends HTTP to the **Selected catalog instance**. The registry and selector are not intermediate servers forwarding the request.

### Not a proxy in front of the service

A proxy is a network process that receives and forwards requests. With proxy-side balancing, clients can send requests to a stable proxy address, and the proxy chooses an upstream instance. Here the caller process chooses the instance and connects to it directly. This removes the need for a forwarding hop in this path, but every caller now needs discovery integration and network access to the advertised addresses. If your platform already requires all traffic through a proxy that owns instance selection, adding a second selection layer in the application may solve no problem.

### Not a live health check on every call

A registered instance is not necessarily eligible for selection. By default, Eureka discovery filters for instances marked `UP`, and even those instances are not guaranteed to be reachable. A health check is an observation of whether an instance answers a probe; it can be outdated too. The registry-backed setup shown here does not probe both catalog instances just before `RestClient` sends each request. If a chosen process goes away, the failure is observed by the HTTP call, and other requests can still select that address until the caller’s candidate view changes.

### Not a global fairness guarantee

Two order replicas have separate in-process counters and local registry views. One may see both catalog instances while the other temporarily sees only one. Even if they see the same list, their starting positions and request rates can differ. There is no shared counter coordinating the two order replicas, and no guarantee of equal work per catalog instance. Add a more involved selection policy only when measurements show that simple local rotation is the wrong fit.

**Key points**
- The caller selects the destination; Eureka does not forward HTTP.
- Candidate eligibility, actual reachability, and request success are different facts.
- Round robin is local to the caller process, not coordinated across the fleet.

## Putting It All Together

Build executable Boot JARs for the two applications. For these commands, name them `catalog-service.jar` and `order-service.jar` and run the commands from the directory containing them. Start each Java process in a separate terminal while Eureka is running.

```bash
java -jar catalog-service.jar --server.port=8081
```

```bash
java -jar catalog-service.jar --server.port=8082
```

```bash
java -jar order-service.jar
```

```mermaid
flowchart TD
    Start["Start two catalogs and one caller"] --> Check["Call the quote endpoint repeatedly"]
    Check -->|Both ports appear| Stop["Stop catalog on port 8081"]
    Check -->|Not both ports| Inspect["Inspect caller candidate list"]
    Stop --> Observe["Observe calls as the view updates"]
    Inspect --> Check
```
1. **Start two catalogs and one caller** so `catalog-service` can have two registrations while the order service listens on port `8080`.
2. **Call the quote endpoint repeatedly** using the same URL every time. The client’s address selection, not a change to the URL, should account for different response ports.
3. If **Both ports appear**, **Stop catalog on port 8081** to test what happens when one advertised destination disappears.
4. If **Not both ports** appear before you stop anything, **Inspect caller candidate list** at the breakpoint. Confirm that the order process sees both registrations before diagnosing the selection policy.
5. After stopping `8081`, **Observe calls as the view updates**. A request can fail while the address remains a candidate. Once the caller sees only `8082`, new selections use `8082`.
6. From **Inspect caller candidate list**, return to **Call the quote endpoint repeatedly** after correcting a registration problem or allowing time for the caller to fetch the updated registry.

Run the following in another terminal. The newline after each call separates the plain-text bodies. `--fail-with-body` makes HTTP errors visible to the caller of `curl` without discarding their bodies.

```bash
for attempt in 1 2 3 4 5 6; do
  curl --silent --show-error --fail-with-body \
    http://localhost:8080/quotes/SKU-42
  printf '\n'
done
```

With both catalog instances visible to the order process and no other quote traffic, expect successful responses to alternate between `catalog port 8081` and `catalog port 8082`, in either starting order. If you see only one port just after startup, inspect the candidate list before changing the code. “Two processes are up” and “this caller sees two eligible registrations” are not equivalent.

Then stop the catalog process on `8081` and repeat the calls. The result depends on when that registration disappears from Eureka and when the caller refreshes its view. A stale selection and a failed call are possible; they are not evidence that the logical URL changed. After the caller’s list reflects the removal, the same order-service code can keep sending quotes to `8082`.

That is the useful change from the original fixed-port client: deployment can change the addresses without a code change in the caller. It also gives you a clear place to look when a quote fails. First verify that the client interprets the name as a service ID, then inspect the candidates it sees, and only then diagnose HTTP to the selected address.

**Key points**
- Verify two registrations using responses from the same logical URL.
- Test removal separately from successful rotation; the caller’s view can lag.
- Debug in request order: builder configuration, candidate list, selected address, HTTP result.
