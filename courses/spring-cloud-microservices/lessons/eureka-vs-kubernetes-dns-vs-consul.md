# Eureka vs Kubernetes DNS vs Consul

On Monday, `orders` calls `http://10.42.1.17:8080/availability` to check whether a warehouse has an item. On Tuesday, a deployment replaces the `inventory` process. Its new address is `10.42.2.34`. The new process is healthy, but checkout still fails because `orders` calls the old address.

You replace the address with the name `inventory`. Now the important question is not what to call the service. It is who turns that name into a destination, and what happens when that destination disappears.

With Eureka, `orders` learns the addresses of individual `inventory` instances and picks one. With an ordinary Kubernetes Service, `orders` connects to a stable virtual address and Kubernetes directs the connection to a backend. With Consul DNS, `orders` can look up addresses drawn from a catalog of services and their health checks.

The request still asks the same business question: is the item available? What changes is where the list of destinations lives, who chooses one, and how long a caller can keep using an outdated answer.

**Service discovery is the process of turning a stable service name into a network destination as the processes behind that name change.**

## Start With Who Chooses the Instance

An *instance* is one running copy of a service. An *endpoint* is an address and port that a caller can connect to. When three `inventory` instances are available, *load balancing* is the act of distributing calls or connections among them. Discovery supplies destinations; load balancing decides how to use them. One product can participate in both without making them the same operation.

Eureka is a *registry*: a service that keeps records of running instances. An `inventory` instance registers a record containing its service name and connection information. A Eureka client in `orders` fetches registry data. Spring Cloud LoadBalancer, a library inside `orders`, chooses an instance for a request. Eureka does not forward that request.

A Kubernetes *Pod* is the unit in which Kubernetes runs one or more containers. The Pods running `inventory` can be replaced and get new addresses. An ordinary Kubernetes Service gives those Pods a stable name and a *ClusterIP*, a virtual address inside the cluster. The Domain Name System, or *DNS*, resolves the name to that address. The cluster network then chooses a backend for the connection. The Java application does not need a list of Pods.

Consul keeps a *catalog*, a collection of registered services and their instances. It can use health checks, such as periodic HTTP requests, to decide which addresses to include in a DNS response. In the plain DNS setup in this lesson, Consul returns instance addresses, not one virtual address. The client's resolver and HTTP transport determine how those answers are used. An ordinary address lookup does not tell an HTTP client which port to use, so `orders` needs a known port.

```mermaid
flowchart TD
    A["orders needs inventory"] --> B["Eureka instance records"]
    B --> C["Spring chooses an instance"]
    A --> D["Kubernetes Service DNS"]
    D --> E["Cluster network chooses a backend"]
    A --> F["Consul DNS instance addresses"]
    F --> G["Client connects to a returned address"]
```

1. `orders needs inventory` starts with the same logical destination in all three deployments. The branches are alternatives, not three steps in one request.
2. `Eureka instance records` supplies addresses and ports to the caller. `Spring chooses an instance` uses that list and directs the HTTP request to the selected endpoint.
3. `Kubernetes Service DNS` resolves the Service name to its ClusterIP. `Cluster network chooses a backend` directs a new connection at that virtual address to a Pod.
4. `Consul DNS instance addresses` returns addresses for eligible catalog entries. `Client connects to a returned address` uses the configured port; a plain DNS lookup does not promise a new instance choice for each HTTP request.

**Key points**
- Discovery finds destinations; load balancing chooses how to use them.
- Eureka gives the application instance records, including ports.
- Ordinary Kubernetes Service DNS gives the application a virtual address.
- Consul DNS can give the application instance addresses filtered by health.

## Call the Same Java API Three Ways

Use a single business operation in all three deployments: `GET /availability?sku=A17` returns plain text. Both Java clients below use `RestClient`, Spring's synchronous HTTP client. They differ only in how the host in the URL becomes a connection destination.

The `inventory` application needs `spring-boot-starter-webmvc`. Put the controller under the package scanned by its Spring Boot application. The example answers for one known SKU so that you can verify a call without adding a database.

```java
package com.example.inventory;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InventoryController {

    @GetMapping("/availability")
    public String availability(@RequestParam("sku") String sku) {
        return "A17".equals(sku) ? "IN_STOCK" : "OUT_OF_STOCK";
    }
}
```

### Eureka: Use a Builder That Understands Service IDs

In the Eureka deployment, use `spring-boot-starter-restclient`, `spring-cloud-starter-netflix-eureka-client`, and `spring-cloud-starter-loadbalancer` in `orders`. Use the Eureka client starter in `inventory` as well. A *service ID* is the lookup key shared by all instances of a service; here it is `inventory`. This example assumes you already run a reachable Eureka server.

Set the following in the `inventory` application's `application.yml`. The `defaultZone` value is the address of the **registry**, not the address of `inventory`. In the `orders` configuration, use the same registry address and set `spring.application.name` to `orders`.

```yaml
spring:
  application:
    name: inventory

eureka:
  client:
    service-url:
      defaultZone: http://eureka:8761/eureka/
```

Mark the `RestClient.Builder` bean with `@LoadBalanced` so Spring Cloud can add the interceptor during bean initialization. A bean is an object managed by Spring. Inject the customized builder into the caller and use it to build the `RestClient` whose interceptor will handle service-ID lookups at request time.

```java
package com.example.orders;

import org.springframework.cloud.client.loadbalancer.LoadBalanced;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class EurekaClientConfiguration {

    @Bean
    @LoadBalanced
    RestClient.Builder inventoryRestClientBuilder() {
        return RestClient.builder()
                .baseUrl("http://inventory"); // The host is a Eureka service ID.
    }
}
```

```java
package com.example.orders;

import org.springframework.cloud.client.loadbalancer.LoadBalanced;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class EurekaInventoryClient {

    private final RestClient client;

    public EurekaInventoryClient(@LoadBalanced RestClient.Builder builder) {
        this.client = builder.build();
    }

    public String availability(String sku) {
        return client.get()
                .uri("/availability?sku={sku}", sku)
                .retrieve()
                .body(String.class);
    }
}
```

The wrong version is `RestClient.builder().baseUrl("http://inventory").build()` constructed directly in the caller. That builder never receives the Spring Cloud interceptor. The HTTP transport tries ordinary name resolution instead. The call might even work on a developer's machine if `inventory` happens to resolve there, masking that Eureka is not being used.

### Kubernetes and Consul: Use a DNS Name

For the DNS deployment, use a regular builder and configure the base URL. Run this caller instead of the Eureka caller; the two are alternative components, not a pair that `orders` must instantiate together. The DNS caller needs `spring-boot-starter-restclient` and does not need a Spring Cloud discovery starter.

```java
package com.example.orders;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class DnsInventoryClient {

    private final RestClient client;

    public DnsInventoryClient(@Value("${inventory.base-url}") String baseUrl) {
        this.client = RestClient.builder()
                .baseUrl(baseUrl) // Use DNS, not a Spring service-ID lookup.
                .build();
    }

    public String availability(String sku) {
        return client.get()
                .uri("/availability?sku={sku}", sku)
                .retrieve()
                .body(String.class);
    }
}
```

In Kubernetes, put `orders` and `inventory` in the same *namespace*, a scope for resource names. For this example, `http://inventory` works from the `orders` Pod. Port `80` is the port exposed by the Service; `targetPort: 8080` is the port on the destination Pod.

```yaml
inventory:
  base-url: http://inventory
```

Save this manifest as `inventory-service.yml`. Its *selector* matches Pods by label. It assumes an existing `inventory` workload whose Pods have the label `app: inventory`, listen on `8080`, and are in the same namespace as the Service. Creating the Service does not create those Pods.

```yaml
apiVersion: v1
kind: Service
metadata:
  name: inventory
spec:
  type: ClusterIP
  selector:
    app: inventory
  ports:
    - name: http
      port: 80
      targetPort: 8080
```

For Consul, configure the resolver used by `orders` to route queries for the `consul` DNS domain to Consul. Then change only the URL in `application.yml`. This example assumes Consul's default DNS domain, a catalog entry named `inventory`, and reachable instances listening on `8080`. The configured port matters: the address records used by this client do not carry it.

```yaml
inventory:
  base-url: http://inventory.service.consul:8080
```

```mermaid
flowchart LR
    A["Call availability for A17"] --> B["EurekaInventoryClient"]
    A --> C["DnsInventoryClient"]
    B --> D["Load-balanced RestClient"]
    C --> E["Plain RestClient"]
    D --> F["GET /availability?sku=A17"]
    E --> F
    F --> G["IN_STOCK"]
```

1. `Call availability for A17` is the operation the checkout flow needs. Deploy either `EurekaInventoryClient` or `DnsInventoryClient`.
2. `EurekaInventoryClient` uses the `Load-balanced RestClient` built in its constructor. At request time, the interceptor treats `inventory` as a service ID and selects an endpoint before the transport sends the request.
3. `DnsInventoryClient` uses the `Plain RestClient` built in its constructor. The HTTP transport uses ordinary name resolution when it needs an address for a new connection.
4. Both paths send `GET /availability?sku=A17`. The controller sends `IN_STOCK`; changing the discovery mechanism does not change that response.

**Key points**
- With Eureka, inject the `@LoadBalanced` builder instead of constructing it yourself.
- With ordinary Kubernetes or Consul DNS, use a plain HTTP client and a resolvable name.
- Use the Kubernetes Service port for ClusterIP and the instance port for plain Consul DNS.

## Under the Hood

A discovery system does two jobs on different clocks. Its *control plane* maintains information about what exists and where it is. Its *data path* carries the business request. Knowing which parts of the control plane a request waits for helps you distinguish a bad lookup from a failed connection.

### Eureka: Choose an Instance Before Sending HTTP

At application startup, Spring Cloud customizes the managed `@LoadBalanced` builder with an interceptor. Separately, the Netflix Eureka client, `com.netflix.discovery.DiscoveryClient`, manages registration and registry refresh. Registration tells the server about an instance. Renewal sends periodic heartbeats to maintain that instance's registration. Scheduled background work refreshes the consumer's local registry view; an `orders` request does not fetch the full registry from the server each time.

At request time, `RestClient` builds a request whose URI host is `inventory`. The interceptor hands the request to Spring Cloud LoadBalancer, which gets candidates from a `ServiceInstanceListSupplier`. The supplier can return a cached list. When it consults discovery, Eureka-backed records come from the Netflix client's local registry. `EurekaDiscoveryClient` is the blocking discovery adapter; a synchronous `RestClient` call can also use the reactive discovery adapter through Spring Cloud LoadBalancer. The records contain addresses and ports, not live sockets. The usual `RoundRobinLoadBalancer` rotates through the list it receives, without coordinating its position with other `orders` processes.

```mermaid
sequenceDiagram
    participant App as Orders
    participant Client as RestClient
    participant LB as Load-balancer interceptor and client
    participant Supplier as Instance list supplier
    participant Reg as Local Eureka registry
    participant HTTP as HTTP transport
    participant Inv as Inventory
    App->>Client: Start GET for SKU A17
    Client->>LB: Intercept request with host inventory
    LB->>Supplier: Request candidate instances
    opt Discovery lookup needed
        Supplier->>Reg: Read matching records through Eureka discovery
        Reg-->>Supplier: Return local instance data
    end
    Supplier-->>LB: Return candidate ServiceInstance records
    alt Candidate available
        LB->>HTTP: Execute request with selected host and port
        HTTP->>Inv: GET /availability?sku=A17
        Inv-->>HTTP: Return HTTP response with IN_STOCK
        HTTP-->>LB: Return HTTP response
        LB-->>Client: Return HTTP response
        Client-->>App: Return body as a String
    else No candidate available
        LB-->>Client: Fail without connecting to a backend
    end
```

1. `Orders` starts the call. The interceptor uses the URI host as a service ID rather than asking DNS to resolve it.
2. The load balancer asks the supplier for candidates. A load-balancer cache hit can satisfy that lookup. Otherwise, Eureka discovery reads the caller's local registry, not the Eureka server.
3. The load balancer selects from the supplied records. If the list is empty, the call fails without a backend connection.
4. The HTTP transport executes the request with the selected host and port. If the selected host is itself a hostname, the transport may still need DNS.
5. `Inventory` responds to `GET /availability?sku=A17` with `IN_STOCK`. The HTTP response returns through the interceptor to `RestClient`, which reads the body as a `String`. The Eureka server carries none of the business traffic.

### Kubernetes: Select a Backend for a Connection

When you create the Service, Kubernetes assigns its ClusterIP. The *EndpointSlice controller* watches Services and Pods and maintains `EndpointSlice` objects, which hold groups of backend addresses, ports, and conditions. Pod readiness indicates whether a Pod should receive ordinary Service traffic. In this example, with the default readiness handling, a Pod that is not ready is not a normal traffic destination.

CoreDNS, the cluster DNS server in a typical installation, uses Kubernetes Service information to answer the name lookup. It gives `orders` the ClusterIP, not the current Pod list. On a cluster using `kube-proxy`, that component watches Service and EndpointSlice changes and programs the node's packet-handling rules. `kube-proxy` does not receive each HTTP request and pick a backend in Java or Go code. The packet path applies the rules when the client connects. Other Kubernetes network implementations can provide the same Service behavior without `kube-proxy`; the diagram shows the common virtual-address model.

```mermaid
sequenceDiagram
    participant App as Orders
    participant DNS as Cluster DNS
    participant Net as Service network
    participant Pod as Inventory Pod
    App->>DNS: Resolve inventory
    DNS-->>App: Return ClusterIP
    App->>Net: Open TCP to ClusterIP port 80
    Net->>Pod: Forward to Pod port 8080
    App->>Pod: Send HTTP on that connection
    Pod-->>App: Return IN_STOCK
```

1. `Orders` resolves `inventory` through its configured resolver when it needs an address and has no usable cached answer. The Pod's DNS search configuration allows the short name to resolve within the namespace.
2. `Cluster DNS` returns the ClusterIP. This answer need not change when the EndpointSlice controller replaces one Pod address with another.
3. `Orders` opens a TCP connection to port `80` on the ClusterIP. `Service network` uses its current backend information to route the connection to port `8080` on an `Inventory Pod`.
4. `Orders` sends HTTP on that connection. The direct arrow to `Inventory Pod` represents the logical exchange; packets still follow the established network mapping.
5. `Inventory Pod` sends `IN_STOCK` along the same connection. If the HTTP client reuses that connection, the next request can go to the same Pod without another DNS lookup or backend choice.

### Consul: Filter the DNS Answer Before Connecting

In the deployment used here, a Consul agent registers `inventory` and runs its configured checks. An agent is the Consul process responsible for tasks such as local service registration and checks. Consul servers keep catalog state. When an `inventory` instance stops answering its HTTP check, the agent reports that change. How soon the new status affects calls depends on the check schedule, catalog visibility, and what clients already have cached or connected.

The DNS interface looks up the service across the catalog and applies health filtering. By default, an instance with a critical check is excluded; a warning is not the same as a critical failure. Use the term *eligible* for a returned endpoint, not *guaranteed healthy*. The instance can fail immediately after an answer is issued.

```mermaid
sequenceDiagram
    participant App as Orders
    participant DNS as Consul DNS
    participant Cat as Catalog
    participant Inv as Inventory
    App->>DNS: Resolve inventory service
    DNS->>Cat: Look up service and checks
    Cat-->>DNS: Return records and status
    DNS-->>App: Return eligible addresses
    App->>Inv: Connect to returned address on port 8080
    App->>Inv: GET /availability?sku=A17
    Inv-->>App: Return IN_STOCK
```

1. `Orders` asks to resolve `inventory.service.consul`. Its resolver routes the query to `Consul DNS`; the diagram omits any forwarding resolver between them.
2. `Consul DNS` looks up `inventory` in `Catalog`. `Catalog` provides instance addresses and check status maintained by registration and check processing, not by probing instances during this DNS lookup.
3. `Consul DNS` returns eligible addresses. If there are no eligible instances, it cannot supply a usable destination.
4. `Orders` connects to a returned address on the configured port `8080` and sends the HTTP request. With plain DNS, Consul is not part of this connection.
5. `Inventory` returns `IN_STOCK`. Reuse of the connection remains a decision for the HTTP transport; Consul does not close it when the catalog changes.

### See It Yourself

For Eureka, set a breakpoint where `RoundRobinLoadBalancer` selects an instance in `orders`, then call `availability("A17")`. Inspect the supplied list and compare the selected instance's host and port with the destination in the outgoing request. To trace the list back to Eureka, trigger a lookup that misses any load-balancer cache and follow the active discovery adapter into the Netflix client's local registry.

For Kubernetes, run `kubectl` with the namespace that contains the workload. Compare the virtual address in the Service with the Pod addresses and readiness conditions in its EndpointSlices. Do this before and after replacing one Pod. The Service address should stay put when only the Pods are replaced.

```bash
kubectl apply -f inventory-service.yml
kubectl get service inventory -o wide
kubectl get endpointslices \
  -l kubernetes.io/service-name=inventory -o yaml
```

For Consul, run `dig` where a local agent exposes DNS on port `8600`. Compare the answer before and after a check turns critical. Then query using the resolver in the `orders` environment: a direct query to the agent can succeed even when the caller's forwarding configuration is wrong.

```bash
dig @127.0.0.1 -p 8600 inventory.service.consul A
dig inventory.service.consul A
```

**Key points**
- Eureka refreshes local instance data separately from the request that uses it.
- Kubernetes DNS names a Service; the network maps new connections to backends.
- Consul filters DNS answers from catalog and check state, not by issuing an inline health check.
- A resolver answer, an instance recommendation, and a successful connection are different observations.

## Plan for Stale Destinations

A *stale destination* is an endpoint the caller can still obtain or use after it has stopped serving requests. Suppose two `inventory` instances are handling checkout traffic and the node running one loses power. It cannot unregister, finish in-flight requests, or notify connections that it is leaving. Each discovery system has some interval during which traffic can still go to the failed instance.

```mermaid
flowchart TD
    A["Inventory node loses power"] --> B["Calls can continue before withdrawal"]
    A --> C["A failure signal may be observed"]
    C --> D["Discovery may withdraw the failed backend"]
    D --> E["Later calls can still use stale addresses or connections"]
    B --> F{"Does this call target the failed instance?"}
    E --> F
    F -->|Yes| G["Connection or request fails; an enforced deadline bounds the wait"]
    F -->|No| H["Call can reach a survivor"]
```

1. The power loss makes the instance unreachable immediately. Calls can fail before discovery detects a problem or withdraws the backend.
2. The failure signal depends on the deployment: missed renewals in Eureka, a readiness or node-status change in Kubernetes, or a service or node health change in Consul.
3. A signal does not guarantee immediate withdrawal. For example, Eureka self-preservation can retain the entry. Even after withdrawal, a caller can still have an older address or an existing connection.
4. A call that targets the failed instance can fail or stall. An enforced caller deadline bounds the wait; discovery does not impose one.
5. A call that targets a surviving instance can succeed if that instance is reachable and has capacity, even before the failed backend is withdrawn.

In Eureka, an instance normally renews its registration every 30 seconds. The default lease expiry setting is 90 seconds, but effective expiry can be about twice that; neither number is an end-to-end failover promise. Server eviction, propagation to clients, and local caching add their own delays. Self-preservation is on by default. When renewals drop sharply, it can retain entries rather than evict many instances during what might be a network partition. That preserves possible destinations at the cost of sometimes retaining dead ones.

In Kubernetes, a rollout can remove an unready Pod from the pool for new connections without changing the DNS answer for the Service. That is not the same as safely ending established connections. To retire a Pod cleanly, plan for *draining*: stop taking new traffic and allow in-flight work time to finish. A power failure does not give the application that opportunity.

For a minimal readiness check on this demo, add the fragment below to the `inventory` application's container definition. A readiness probe controls traffic eligibility; it does not restart the container. `/availability` returns `200` even for an out-of-stock SKU, so the probe checks whether the HTTP route can answer, not whether a product is available. For a real service, give readiness a dedicated endpoint whose success reflects whether the instance can serve traffic.

```yaml
name: inventory
image: inventory:lesson
ports:
  - containerPort: 8080
readinessProbe:
  httpGet:
    path: /availability?sku=A17
    port: 8080
  periodSeconds: 5
```

In Consul, a failed check can exclude an instance from new DNS answers, but resolvers and clients can still have older answers. A DNS record's *time to live*, or TTL, describes how long the record may be cached. It does not describe how long an HTTP connection may be reused. Shortening DNS cache duration can increase lookup traffic when it causes more cache misses, but it does not repair sockets already open to a failed process.

The wrong fix is to increase retries until checkout works. If both `orders` replicas retry every failed inventory call immediately, they can overload the one healthy instance. Start with a bounded call and no automatic retry. If you later add one for this read, make it fit within the original checkout deadline and verify that it does not just repeat the same failing connection. Measure connection failures, timeouts, and downstream HTTP responses separately: they need different fixes.

**Key points**
- Membership changes take time to reach the caller or the network path.
- Removing a destination from discovery does not drain existing connections.
- Set call limits and test instance loss while traffic is flowing.
- Retry only when the operation and the surviving capacity can tolerate it.

## What Service Discovery Is NOT

```mermaid
flowchart LR
    A["Discovery returns a destination"] --> B["Readiness must still be checked"]
    A --> C["Traffic distribution has separate rules"]
    A --> D["Identity must still be verified"]
```

1. `Discovery returns a destination` tells the caller where it can attempt a connection.
2. `Readiness must still be checked` means the destination must be able to do useful work; a registry entry or DNS answer alone does not prove that.
3. `Traffic distribution has separate rules` means the load balancer, network, or HTTP client's connection reuse determines where successive requests go.
4. `Identity must still be verified` means the caller needs a way to authenticate the endpoint and the receiving service must decide whether to authorize the caller.

### Not a Guarantee of Readiness

A Eureka heartbeat shows that a process can renew its registration. It does not show that the process can query its stock database. A Kubernetes readiness probe or a Consul HTTP check can test more than liveness, but each check is a sample. It can be green at 12:00:00 and the next business request can fail at 12:00:01. Check what matters to the request, and do not make a frequently run probe perform expensive business work.

### Not a Promise of Equal Traffic

Three returned addresses do not imply a third of requests per address. Eureka with round-robin selection rotates through the caller's visible list, not through a global schedule shared by all callers. With an ordinary Kubernetes Service, a long-lived connection can carry many requests to one Pod. With Consul DNS, multiple addresses in an answer do not guarantee a new choice per request. If one instance is overloaded, inspect request counts and connection lifetimes before blaming the registry.

### Not Authentication or Authorization

Authentication establishes who is on the other end of the connection. Authorization decides what that identity is allowed to do. A discovery record named `inventory` does neither. Use the deployment's security design to verify the destination and authorize `orders` to read availability. The `http://` examples isolate discovery for learning; they do not prescribe how to protect production traffic.

**Key points**
- Registration, liveness, and readiness answer different questions.
- An address list does not specify how business requests are distributed.
- Discovery does not replace service identity or access control.

## Putting It All Together

Choose based on where `orders` runs and who already owns destination state. If `orders` and `inventory` run in the same Kubernetes cluster and the caller does not need to inspect individual instances, start with an ordinary Kubernetes Service. Kubernetes already tracks the backend Pods. Adding a second registry means managing another list of endpoints, another set of failure timings, and another system to inspect during an incident.

Keep Eureka when your Spring services already use it and the caller benefits from selecting an instance, particularly outside Kubernetes. You take on operating the registry and understanding client refresh behavior. That can be a sensible cost; installing Eureka solely to turn `inventory` into an in-cluster address usually is not.

Use Consul DNS when an existing Consul deployment supplies the catalog for the environments the caller needs, such as services split across virtual machines and containers. Verify name resolution from the caller's environment and network reachability to the returned addresses. A catalog entry does not create a network route between environments.

```mermaid
flowchart TD
    A["Choose discovery for orders"] --> B{"One cluster and no instance selection?"}
    B -->|Yes| C["Start with a Kubernetes Service"]
    B -->|No| D{"Shared Consul catalog already in use?"}
    D -->|Yes| E["Use Consul DNS if endpoints are reachable"]
    D -->|No| F{"Spring fleet already uses Eureka?"}
    F -->|Yes| G["Keep Eureka and client selection"]
    F -->|No| H["Choose one registry with the platform team"]
```

1. `Choose discovery for orders` starts with the caller's deployment and whether it needs to see individual `inventory` instances.
2. `One cluster and no instance selection?` leads to `Start with a Kubernetes Service` on Yes. The platform already supplies the virtual address and backend updates.
3. On No, `Shared Consul catalog already in use?` asks whether the needed environments already share that source of endpoint information. On Yes, `Use Consul DNS if endpoints are reachable` avoids duplicating registration and makes reachability an explicit check.
4. On No, `Spring fleet already uses Eureka?` tests for the other established registry in this example. On Yes, `Keep Eureka and client selection` preserves the current ownership and programming model.
5. On No, `Choose one registry with the platform team` makes ownership explicit. The decision is about who can run and debug the system, not which library can be added fastest.

Before you call the choice finished, deploy two `inventory` instances and run repeated `A17` requests through `orders`. Remove one instance during traffic, then repeat with an abrupt failure. Record when discovery stops offering the old destination, when calls stop reaching it, and how the surviving instance behaves. Those are distinct observations. They show whether the design that worked with one instance and no failures still behaves well during a checkout rush.

**Key points**
- Prefer the discovery mechanism your deployment platform already maintains.
- Use Eureka when caller-side selection is useful; use Consul DNS when its catalog already covers the reachable endpoints.
- Validate discovery under both planned removal and abrupt instance loss.
