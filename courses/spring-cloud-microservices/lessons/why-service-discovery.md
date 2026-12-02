# Why Service Discovery?

Your shop runs two Java applications. `order-service` asks `inventory-service` how many keyboards are in stock. On your laptop, inventory listens at `http://localhost:8082`. You put that address in `application.yml`, and orders go through.

Before a sale, you start a second inventory instance. An instance is one running copy of an application. The new copy answers requests on port `8083`, but it handles none of the order traffic. Order still has exactly one destination in its configuration.

Then the machine running the first copy is replaced. The replacement has a new address. Inventory is running, but orders fail because the caller keeps dialing the old machine. Someone has to update the address and restart order.

Now give both inventory copies the same logical name: `inventory-service`. The name identifies what they do, not where they run. Each copy reports its own address to a shared directory. Order uses the name to find candidates and sends the stock request directly to one of them.

**Service discovery is how a caller finds candidate network addresses for a service at run time using its logical name.**

## Separate the Name From the Address

The bug in the original setup is not that the URL lives in YAML. The bug is that a caller owns a fact that another application can change. Order knows it needs inventory; it should not need to know which machine inventory runs on this morning.

An address tells a caller where to connect: a host identifies the destination, and a port identifies where the process listens. A logical name gives the caller a stable way to ask for the service even when those details move. Keeping those two pieces of information separate matters more as more callers depend on the same service.

```mermaid
flowchart LR
    O["Order config"] --> A["Inventory A at the old address"]
    R["Returns config"] --> A
    C["Catalog config"] --> A
    A -->|"Host replaced"| B["Inventory B at the new address"]
```
1. **Order config** points to **Inventory A at the old address**, so order sends stock requests there.
2. **Returns config** points to **Inventory A at the old address** too. Returns now holds a separate copy of the same deployment fact.
3. **Catalog config** adds a third reference to **Inventory A at the old address**. None of the three references can update the others.
4. When the host is replaced, **Inventory B at the new address** can serve the same API. The replacement arrow is not a forwarding rule: all three callers still have the old address.

A **service registry** is a directory that stores instance records under service names. A record identifies an individual copy and includes contact details such as its host and port. Netflix Eureka is the registry used in this chapter. Each participating application needs a way to reach Eureka, but callers no longer need an address for every individual inventory copy.

Four operations keep the directory useful. On **registration**, a copy announces itself. A **heartbeat** is a periodic message that renews its **lease**. When renewals stop, the lease can eventually expire and make the registration eligible for removal; expiration does not remove it immediately. On a clean shutdown, **deregistration** asks the registry to remove the copy. A **lookup** asks for the candidates under a service name. If a process crashes, it cannot deregister, which is why registration is not permanent.

The caller can use the result itself. That is **client-side discovery**: order reads the candidates, picks one, and opens the HTTP connection directly. Eureka and Spring Cloud support this model. Discovery tells you who is eligible; **load balancing** is the separate decision about who gets this request.

You can also put that decision in front of inventory. With **server-side discovery**, order calls a stable address and infrastructure routes the request to a copy. A normal Kubernetes Service is an example: the service name can resolve through DNS, the system that maps names to network addresses, to a stable virtual address; Kubernetes networking takes care of forwarding to a backend. The application does not need to fetch a list of inventory copies.

If your database or payment provider already gives you a stable endpoint, a configured URL may be all you need. A registry does not make that endpoint more stable. It earns its keep when you own a changing set of addresses and otherwise have to distribute those changes to callers yourself.

**Key points**
- Keep the service name stable even when instance addresses change.
- A registry tracks instance records, not business requests.
- Client-side and server-side discovery differ in who picks the destination.

## Run the Same Lookup Against Two Copies

Here is the version that pins order to one instance. The Spring Boot `spring-boot-starter-restclient` starter supplies the `RestClient.Builder`, which creates an HTTP client. The record describes the stock response that the client reads from JSON.

```java
package com.example.order;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class FixedAddressInventoryClient {

    public record Stock(String sku, int available, int servedByPort) {}

    private final RestClient restClient;

    public FixedAddressInventoryClient(
            RestClient.Builder builder,
            @Value("${inventory.base-url}") String baseUrl) {
        this.restClient = builder.baseUrl(baseUrl).build(); // Pins calls to one destination.
    }

    public Stock stockFor(String sku) {
        return restClient.get()
                .uri("/api/inventory/{sku}", sku)
                .retrieve()
                .body(Stock.class);
    }
}
```

```yaml
inventory:
  base-url: http://localhost:8082
```

You can restart port `8082` or change the property. Neither operation teaches this client that port `8083` is another valid destination. And once you deploy order and inventory on different machines, `localhost` means order's own machine, not inventory's.

The replacement keeps the same HTTP path and changes how the destination is found. Spring Cloud's `DiscoveryClient` is an interface for looking up services. Each `ServiceInstance` in its result describes one candidate. This example picks one at random to make the selection visible. It does not try to measure load or guarantee that consecutive calls go to different copies.

```mermaid
flowchart TD
    A["Order receives a stock lookup"] --> B["Read candidates for inventory-service"]
    B -->|"No candidates"| C["Return 503"]
    B -->|"Candidates found"| D["Pick one address"]
    D --> E["Send the stock request"]
    E -->|"Stock body received"| F["Return stock data"]
    E -->|"Call fails or body is missing"| G["Return 502"]
```
1. **Order receives a stock lookup** for a product, such as `KB-01`, and needs inventory to answer it.
2. **Read candidates for inventory-service** resolves the logical name to the instance records available to this caller.
3. If there are no candidates, **Return 503** tells the caller that order has no inventory destination to try.
4. If candidates are found, **Pick one address** chooses a single copy without assuming that copy will answer.
5. **Send the stock request** uses the chosen address and the existing inventory API path. No request is sent to the registry on this path.
6. If a stock body is received, **Return stock data** passes it back to the caller.
7. If the call fails or the body is missing, **Return 502** reports a dependency failure instead of inventing a stock count.

Use `DiscoveredInventoryClient.java` in the discovery version of order. Leave `FixedAddressInventoryClient` out of that version so Spring does not try to create it with the removed property.

```java
package com.example.order;

import java.net.URI;
import java.util.List;
import java.util.concurrent.ThreadLocalRandom;

import org.springframework.cloud.client.ServiceInstance;
import org.springframework.cloud.client.discovery.DiscoveryClient;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.util.UriComponentsBuilder;

@Component
public class DiscoveredInventoryClient {

    public record StockReply(String sku, int available, int servedByPort) {}

    private final DiscoveryClient discoveryClient;
    private final RestClient restClient;

    public DiscoveredInventoryClient(
            DiscoveryClient discoveryClient, RestClient restClient) {
        this.discoveryClient = discoveryClient;
        this.restClient = restClient;
    }

    public StockReply stockFor(String sku) {
        List<ServiceInstance> candidates =
                discoveryClient.getInstances("inventory-service");

        if (candidates.isEmpty()) { // No address is a normal failure case.
            throw new ResponseStatusException(
                    HttpStatus.SERVICE_UNAVAILABLE, "No inventory instance available");
        }

        int index = ThreadLocalRandom.current().nextInt(candidates.size());
        URI target = UriComponentsBuilder.fromUri(candidates.get(index).getUri())
                .pathSegment("api", "inventory", "{sku}")
                .encode()
                .buildAndExpand(sku)
                .toUri();

        StockReply reply;
        try {
            reply = restClient.get().uri(target).retrieve().body(StockReply.class);
        }
        catch (RestClientException failure) {
            throw new ResponseStatusException(
                    HttpStatus.BAD_GATEWAY, "Inventory request failed", failure);
        }

        if (reply == null) {
            throw new ResponseStatusException(
                    HttpStatus.BAD_GATEWAY, "Inventory returned no stock data");
        }

        return reply;
    }
}
```

In `OrderApplication.java`, expose a stock lookup so you can exercise the order-to-inventory call with `curl`. Configure connection and read timeouts on the HTTP client. The one- and two-second values are for this lab; they are not a recommended production budget. The sample makes one attempt in application code.

```java
package com.example.order;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;

@SpringBootApplication
public class OrderApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }

    @Bean
    RestClient inventoryRestClient(RestClient.Builder builder) {
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(1))
                .build();
        var requestFactory = new JdkClientHttpRequestFactory(client);
        requestFactory.setReadTimeout(Duration.ofSeconds(2));
        return builder.requestFactory(requestFactory).build();
    }
}

@RestController
class OrderController {

    private final DiscoveredInventoryClient inventoryClient;

    OrderController(DiscoveredInventoryClient inventoryClient) {
        this.inventoryClient = inventoryClient;
    }

    @GetMapping("/api/orders/stock/{sku}")
    DiscoveredInventoryClient.StockReply stockFor(@PathVariable("sku") String sku) {
        return inventoryClient.stockFor(sku);
    }
}
```

In order's `application.yml`, `defaultZone` gives the Eureka client its registry URL. This lab calls order directly on port `8081`, so order needs to fetch the registry but does not need to advertise itself there.

```yaml
server:
  port: 8081
spring:
  application:
    name: order-service
eureka:
  client:
    register-with-eureka: false
    fetch-registry: true
    service-url:
      defaultZone: http://localhost:8761/eureka/
```

Inventory is a separate Boot application. Put the following in `InventoryApplication.java`. It reports its port so you can tell the copies apart. The count of 17 is fixed lab data, not a reservation or a promise that the item will still be in stock at checkout.

```java
package com.example.inventory;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class InventoryApplication {

    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}

@RestController
class InventoryController {

    public record StockResponse(String sku, int available, int servedByPort) {}

    private final int servedByPort;

    InventoryController(@Value("${server.port}") int servedByPort) {
        this.servedByPort = servedByPort;
    }

    @GetMapping("/api/inventory/{sku}")
    StockResponse stockFor(@PathVariable("sku") String sku) {
        return new StockResponse(sku, 17, servedByPort);
    }
}
```

Both copies use inventory's `application.yml`. They share the application name but use distinct instance IDs, so Eureka can hold both records at once. `localhost` is the address advertised to order for this single-machine lab. Do not advertise it when the caller runs on another machine or in a separate container.

```yaml
server:
  port: 8082
spring:
  application:
    name: inventory-service
eureka:
  instance:
    hostname: localhost
    instance-id: "${spring.application.name}:${server.port}"
  client:
    register-with-eureka: true
    fetch-registry: false
    service-url:
      defaultZone: http://localhost:8761/eureka/
```

Use Java 25 and Spring Boot 4.2.0 for both projects. Import the Spring Cloud 2026.0.0 dependency management bill of materials, `org.springframework.cloud:spring-cloud-dependencies`, which supplies compatible Cloud dependency versions. Add `spring-boot-starter-webmvc` and `spring-cloud-starter-netflix-eureka-client` to both projects, and `spring-boot-starter-restclient` to order. No load-balancer starter is needed for an example that explicitly picks its own candidate.

The lab assumes Eureka is already listening on port `8761`; the next lesson builds that server. Start one inventory process with its default port and a second with `--server.port=8083`. Once order has fetched both registrations, repeat the following request and watch `servedByPort`. Seeing the same port several times in a row is valid; the selector does not alternate.

```bash
curl -i http://localhost:8081/api/orders/stock/KB-01
```

**Key points**
- The discovery version changes the destination lookup, not the inventory API.
- Both inventory copies share a service name and have distinct instance IDs.
- An empty candidate list is different from an HTTP call to a candidate that fails.

## Under the Hood

Start with the line `discoveryClient.getInstances("inventory-service")`. It looks like a request for fresh information, but with Eureka this line reads a local copy of the registry. That local copy is a **cache**: data fetched earlier and retained in the order process so it can answer repeated lookups without making another network call. To understand where the list comes from, follow the inventory process first, then the order process.

### Inventory Publishes Its Address

When inventory starts, Spring Boot loads `application.yml` and creates the Eureka client infrastructure supplied by the starter. The Netflix client holds its own advertised details in an `InstanceInfo` record. In the lab that information includes the inventory name, `localhost`, the chosen port, and an ID that distinguishes `inventory-service:8082` from `inventory-service:8083`.

`EurekaAutoServiceRegistration` ties Spring's application lifecycle to `EurekaServiceRegistry`. Registration through the Spring adapter sets the local instance status; the Netflix client handles sending the registration to the server. The server receives a `POST` to `/eureka/apps/{appName}`. On the server, `AbstractInstanceRegistry` keeps a concurrent map organized by application name and instance ID. The stored entry is a `Lease<InstanceInfo>`: the address record and the timing state needed to decide whether it can expire.

During initialization, the Netflix client schedules heartbeats and instance-info replication without waiting for registration to succeed. If a heartbeat finds that the server has no record for the instance, the client attempts to register again. A renewal sends a `PUT` to `/eureka/apps/{appName}/{id}` so the server can extend the existing lease rather than re-create the record every time. A clean client shutdown can send a `DELETE` to the same instance path. A stopped process cannot send anything, so the server must decide later whether an entry with no renewals can be removed.

### Order Fetches a Copy, Then Serves Requests

Order is configured to fetch the registry. At client initialization, the Netflix `DiscoveryClient` attempts an initial fetch. A full fetch reads `/eureka/apps`. Later, background tasks refresh order's local copy. They can fetch a **delta**, meaning changes since the previously fetched state rather than the whole list, and fall back to a full fetch when needed. In the order process, Netflix's `Applications` holds the fetched registry data and provides access to instance records by logical address.

Spring Cloud and Netflix both use the name `DiscoveryClient`, but they are different types. The application injects Spring Cloud's `org.springframework.cloud.client.discovery.DiscoveryClient` interface. The Eureka-backed adapter, `EurekaDiscoveryClient`, delegates to the Netflix `EurekaClient` API. Its `getInstancesByVipAddress` operation looks up the **virtual host name**, Eureka's logical lookup name here. It does not resolve `inventory-service` through DNS.

```mermaid
sequenceDiagram
    participant O as Order
    participant C as Cloud
    participant N as Netflix
    participant E as Eureka
    participant I as Inventory
    Note over N,E: Startup and background refresh
    N->>E: Fetch registry
    E-->>N: Full list or changes
    Note over O,I: One stock request
    O->>C: getInstances inventory-service
    C->>N: Look up virtual host name
    N-->>C: Cached instance records
    C-->>O: List of ServiceInstance
    O->>I: GET /api/inventory/KB-01
    I-->>O: Stock JSON
```
1. **Startup and background refresh** is a separate phase from serving a stock request. **Netflix**, the client within order, asks **Eureka** for registry data.
2. **Eureka** returns a full list or changes. **Netflix** updates the local state that subsequent calls can read.
3. **One stock request** starts when **Order** calls **Cloud**, the Spring Cloud discovery API, with `inventory-service`.
4. **Cloud** asks **Netflix** to look up that virtual host name. This call stays inside the order process.
5. **Netflix** returns the matching cached instance records to **Cloud** without waiting for another server fetch.
6. **Cloud** adapts the records and returns a `List<ServiceInstance>` to **Order**. The list contains candidates, not a destination already chosen for this call.
7. **Order** picks one candidate, builds the URI, and sends `GET /api/inventory/KB-01` directly to **Inventory**.
8. **Inventory** returns the stock JSON to **Order**. `RestClient` reads it into `StockReply`; the registry is not part of that exchange.

Order attempts the initial registry fetch during Netflix client initialization. Later registry refreshes in order and periodic heartbeats in inventory run on client background threads. The stock lookup and blocking `RestClient` call run on the thread handling the order HTTP request. The separation is deliberate: a sale can multiply stock lookups without making every one of them a registry fetch. The cost is that what order knows about inventory can lag what Eureka knows, and both can lag what is actually running.

### See It Yourself

With the lab running, ask Eureka for its registry view. Look for both `inventory-service:8082` and `inventory-service:8083` in the returned records.

```bash
curl -fsS -H 'Accept: application/json' http://localhost:8761/eureka/apps
```

In order, set a breakpoint in `EurekaDiscoveryClient.getInstances` and send a stock request. Step into the Netflix lookup and inspect the returned records. Then set a separate breakpoint in `com.netflix.discovery.DiscoveryClient.fetchRegistry`: it follows the fetch schedule, not the stock request. If a breakpoint suspends all threads for a long time, resume before drawing conclusions about heartbeat or refresh timing.

**Key points**
- Eureka stores leases by application name and instance ID.
- The Netflix client fetches registry state separately from business requests.
- `getInstances` reads the caller's local view; the HTTP request goes to inventory.

## Design for Stale Answers

Suppose port `8082` disappears while port `8083` stays up. Order may still select `8082` even though there is a working copy. The last heartbeat may have succeeded, the server may not have removed the lease, or order may not have fetched the removal. These are different delays. A lease setting alone does not tell you how long a dead address can appear in a caller's list.

Eureka's default renewal interval is 30 seconds and its nominal lease expiry is 90 seconds. For a renewed lease, the effective expiry check is roughly twice that nominal duration after the last renewal: lease renewal moves the stored timestamp forward by the lease duration, and expiry applies the duration again. Even then, removal waits for an eviction pass. **Eviction** is the server's removal of an expired record. The caller still has to receive and apply that change.

Eureka also enables **self-preservation** by default. When renewals drop broadly, the server can suspend expiry-based removals rather than assume that many instances died at once. A network partition, in which parts of the system cannot reach each other, is one reason that choice helps. The trade-off is that a dead instance may remain listed longer. Do not treat 90 seconds, or even roughly 180 seconds, as a removal deadline.

A registry outage exposes the other side of caching. A caller that already has good addresses may keep working. A newly started caller with no cached records does not get that benefit.

```mermaid
flowchart TD
    A["Registry refresh fails"] --> B["Order has cached addresses"]
    A --> C["Order has no candidates"]
    B --> D["Try a cached address"]
    D -->|"Responds with stock"| E["Return stock data"]
    D -->|"Request fails"| F["Return 502 in the lab"]
    C --> G["Return 503 in the lab"]
```
1. **Registry refresh fails** means order cannot update its view. It does not by itself say whether inventory is reachable.
2. If **Order has cached addresses**, it can **Try a cached address** without consulting Eureka again for that request.
3. If the selected address responds with stock, **Return stock data** keeps the request working despite the refresh failure.
4. If the request to that address fails, **Return 502 in the lab** reports that order found a destination but could not get usable data from it.
5. If **Order has no candidates**, **Return 503 in the lab** reports that there was no destination to try. This is possible for a caller that started during the outage and has not fetched any records.

Do not collapse discovery and selection into an unchecked list access. This version throws before making an HTTP request if the list is empty. It also sends all calls to the first copy for as long as the returned order stays the same.

```java
package com.example.order;

import java.net.URI;

import org.springframework.cloud.client.discovery.DiscoveryClient;

public final class UncheckedInventoryLookup {

    private final DiscoveryClient discoveryClient;

    public UncheckedInventoryLookup(DiscoveryClient discoveryClient) {
        this.discoveryClient = discoveryClient;
    }

    public URI endpoint() {
        return discoveryClient.getInstances("inventory-service")
                .getFirst() // Throws when discovery returns no candidates.
                .getUri();
    }
}
```

The guarded version handles the empty list and configures connection and request timeouts. With this JDK request factory, the read timeout also bounds reading the response body. Spring closes the body stream when the timeout elapses, so a stalled body surfaces as a `RestClientException`, which the lab maps to `502`, instead of holding the request thread indefinitely. Under load, the wait matters as much as the final status. If 200 requests per second all spend two seconds waiting on inventory, about 400 requests can be waiting at once, if the caller has capacity to admit them. If it does not, requests queue or fail sooner. A timeout is part of controlling this pressure; discovery does not provide one.

A retry is another attempt after a failed call. Retrying a stock read against a different candidate can make sense if there is time left to answer, but a retry adds load precisely when some part of the system is already struggling. Do not apply the same rule blindly to an operation that changes inventory: a lost response does not prove the first attempt had no effect. The lab deliberately reports the first failure instead.

When you operate this design, distinguish refresh failures, empty candidate lists, and failures after an address was selected. If fresh callers see empty lists while existing callers succeed, investigate registry access and registration. If callers have candidates but connections fail, compare the advertised host and port with what those callers can actually reach. Those failures need different fixes.

**Key points**
- Lease expiry, server eviction, and caller refresh are separate steps.
- A cache can keep a working caller running or preserve a dead address.
- Bound dependency waits and distinguish lookup failure from request failure.

## What Service Discovery Is NOT

Discovery is one step in getting a request to a useful destination. Keep its responsibility separate from the checks that inform it and the choices made after it.

```mermaid
flowchart LR
    H["Health check"] -->|"May inform"| D["Discovery"]
    D -->|"Candidate addresses"| L["Load balancing"]
    L -->|"Chosen address"| I["Inventory request"]
```
1. A **Health check** tests whether an instance can do useful work. Its result **May inform** discovery if the application or platform publishes that information to the registry.
2. **Discovery** supplies **Candidate addresses** to the code or infrastructure responsible for load balancing.
3. **Load balancing** supplies the **Chosen address** for one request. It cannot establish that the address will still work when contacted.
4. The **Inventory request** is the actual HTTP exchange. You know its outcome only after attempting it.

### It Is Not Load Balancing

Discovery answers “where could I send this?” Load balancing answers “which candidate should get this request?” The lab's random choice is a small, explicit example of the second job. You can change that selection policy without changing how inventory registers. Conversely, a proxy can balance requests across a configured list without using Eureka at all.

### It Is Not Health Monitoring

A heartbeat establishes that an instance could send a renewal. It does not establish that inventory can reach its database, return correct counts, or respond fast enough to accept traffic. Even if health information feeds into the registry, you still need to observe application failures and alert on them. A registry entry is not a substitute for knowing whether customers can place orders.

### It Is Not a Guarantee of a Successful Call

Inventory can crash after order selects it and before the connection opens. It can also accept the connection and return an error. The registry reduces the work of maintaining addresses; it cannot eliminate the gap between learning an address and using it. Handle that failure at the call boundary, not by pretending unavailable stock data means zero stock.

**Key points**
- Discovery supplies addresses; selection chooses one.
- A heartbeat says less than a successful business request.
- A valid registry entry cannot promise a successful HTTP exchange.

## Putting It All Together

Revisit the overnight host replacement. The old inventory instance stops renewing its lease. The replacement registers under `inventory-service` with its own address. Order changes none of its configuration. As its registry view catches up, it learns about the replacement and stops selecting the old address.

```mermaid
flowchart TD
    A["Inventory A on the old host"] -->|"Host stops"| C["Heartbeats from A stop"]
    B["Inventory B on the new host"] -->|"Registers the same name"| D["Eureka adds B"]
    C -->|"Expiry and eviction allow removal"| E["Eureka removes A"]
    D --> F["Order refreshes its view"]
    E --> F
    F -->|"B is visible and selected"| G["Order calls B without a config edit"]
```
1. When **Inventory A on the old host** stops, **Heartbeats from A stop**. A crash sends no deregistration message.
2. **Inventory B on the new host** registers the same `inventory-service` name. **Eureka adds B** with the address of the replacement.
3. Once A's lease is expired and eviction is allowed, **Eureka removes A**. The addition of B and removal of A are independent; an intermediate view can show both, one, or neither.
4. **Order refreshes its view** and eventually sees B's addition and A's removal. It does not need both changes to arrive in the same fetch.
5. **Order calls B without a config edit** because its code still asks for `inventory-service`, not an old host or port.

Use that replacement as a design test. If a stable name already keeps callers insulated from machine changes, use it. An API gateway, the front door for external traffic, may use discovery to find its own targets, but adding a gateway does not answer how internal callers find inventory. If the deployment platform already answers that question, running a separate registry adds another component to operate, secure, and monitor.

If the platform does not supply a stable route and callers need to follow changing instance addresses, Eureka gives them a shared directory. The system for the rest of this chapter has `discovery-server` on `8761`, inventory on `8082` and `8083`, and order on `8081`. The next lesson starts the registry. As the chapter adds registration and load balancing, keep asking which setting changes what an instance advertises, what a caller can see, or which candidate receives a request.

**Key points**
- Discovery removes per-caller address edits, not the delay while changes propagate.
- Prefer an existing stable route when it already solves the problem.
- Keep the logical service name in code and treat the returned address as a candidate.
