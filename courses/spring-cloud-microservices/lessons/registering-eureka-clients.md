# Registering Eureka Clients

You start `inventory-service` on port 8082. The order application can check stock because its configuration contains `http://localhost:8082`. Then you start a second copy on port 8083. The order application still calls 8082. If you stop that copy, orders lose access to stock even though the other copy is running.

Your Eureka server is already listening on port 8761. It holds a registry: a directory of running application copies and the addresses where they accept requests. Right now the directory is empty because neither application has told Eureka about itself.

You add the Eureka client starter to both applications and give each application a name and the server's address. The two inventory copies report the same application name but different ports. The order application downloads the directory and can now find both copies without having either port in its configuration.

The order application still sends its stock request directly to inventory. Eureka supplies the address; it does not forward the request. That distinction matters when the directory is temporarily out of date or the server cannot be reached.

**A Eureka client is an application that registers its own running instance with Eureka, downloads the registry to find other instances, or does both.**

## Two Addresses, Two Jobs

A *service* is an application identified by a logical name, such as `inventory-service`. An *instance* is one running copy of that service. The copies on ports 8082 and 8083 share a service name but have separate instance IDs so Eureka can update or remove one without touching the other.

The Eureka URL and the inventory URL answer different questions. `http://localhost:8761/eureka/` tells a client where to publish or download directory entries. `http://localhost:8082` is an example of an *advertised address*: the address an inventory copy tells callers to use. The first URL must work from each Eureka client. The second must work from each application that calls inventory. One can work while the other fails.

```mermaid
flowchart LR
    I["Inventory process"] -->|"Registers and renews"| E["Eureka server"]
    O["Order process"] -->|"Downloads the registry"| E
    O -->|"Requests stock"| I
```
1. The **Inventory process** registers with the **Eureka server** and periodically renews its entry so the server knows the process is still checking in.
2. The **Order process** downloads the directory from the **Eureka server** and keeps a local copy. It does not ask the server to resolve an address for every stock request.
3. The **Order process** requests stock directly from the **Inventory process** at an address from that local copy. The stock response never passes through Eureka.

Registration and lookup are independent. Both are enabled by default, which is what you want for this lab: inventory and order both appear on the dashboard, and order can look up inventory. If you build a diagnostic application that reads the directory but should not appear in it, make that application fetch-only:

```yaml
eureka:
  client:
    register-with-eureka: false # Read the registry without publishing this process.
    fetch-registry: true
```

Conversely, a service that only receives calls and never performs a lookup can set `fetch-registry: false` and keep registration enabled. That saves it from downloading and storing a directory it does not use. Keep the defaults for this exercise so you can observe both jobs.

The trade is recurring network traffic and a directory that can lag reality. For a single fixed endpoint that already has a stable address in your environment, adding Eureka just to replace one configuration value may not be worth running a registry. Here it pays off because the inventory processes can come and go without an order-service configuration change.

**Key points**
- The service name identifies what you want; the instance ID distinguishes one running copy.
- The Eureka URL is where clients exchange directory information, not where they request stock.
- A client can register, fetch, or do both.

## Wire the Two Applications

Create two Maven applications, `inventory-service` and `order-service`. Use this `pom.xml` for both, changing the `artifactId` to `order-service` in the second copy. A Maven bill of materials, or BOM, supplies compatible dependency versions for the Spring Cloud release so you do not set a version on the Eureka starter separately.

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
    <artifactId>inventory-service</artifactId>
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
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-actuator</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.cloud</groupId>
            <artifactId>spring-cloud-starter-netflix-eureka-client</artifactId>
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

An auto-configuration is Spring code that creates beans when its dependencies and conditions are present. The Eureka starter brings the client auto-configuration, so there is no `@Enable...` annotation to add. The REST client starter provides the builder used for the stock call and makes `RestClient` available as a transport for the Eureka client. Those are separate HTTP conversations. Actuator supplies application health information for the optional health integration later.

### Inventory Publishes an Address

In `inventory-service/src/main/resources/application.yml`, explicitly set both the application name and the registry URL. Without the application name, you get a placeholder instead of a useful name for callers. Use hyphens rather than underscores: some discovery integrations use the service name in the hostname position of a URL.

```yaml
spring:
  application:
    name: inventory-service

server:
  port: 8082

eureka:
  client:
    service-url:
      defaultZone: http://localhost:8761/eureka/ # Keep the map key's spelling.
```

Put this application in `InventoryApplication.java` under the `com.example.inventory` package. The endpoint reads the actual listening port during the request. This lets you tell which copy responded, even if you later ask the operating system to assign a free port.

```java
package com.example.inventory;

import java.util.Map;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.core.env.Environment;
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
class InventoryEndpoint {

    record StockReply(String sku, int available, int servedByPort) {}

    private final Map<String, Integer> stock = Map.of("KB-01", 12, "MS-02", 0);
    private final Environment environment;

    InventoryEndpoint(Environment environment) {
        this.environment = environment;
    }

    @GetMapping("/api/inventory/{sku}")
    StockReply stockFor(@PathVariable("sku") String sku) {
        int port = environment.getRequiredProperty("local.server.port", Integer.class);
        return new StockReply(sku, stock.getOrDefault(sku, 0), port);
    }
}
```

### Order Finds the Address

In `order-service/src/main/resources/application.yml`, keep the Eureka address and remove the old `inventory.base-url`. There is no inventory hostname or port in this file.

```yaml
spring:
  application:
    name: order-service

server:
  port: 8081

eureka:
  client:
    service-url:
      defaultZone: http://localhost:8761/eureka/
```

Spring Cloud Commons defines `DiscoveryClient`, the interface for finding instances by service name. It returns `ServiceInstance` objects, each of which exposes an address through `getUri()`. The order endpoint uses that interface, not Netflix-specific types. Put it in `OrderApplication.java` under `com.example.order`.

```java
package com.example.order;

import java.net.URI;
import java.util.List;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.client.ServiceInstance;
import org.springframework.cloud.client.discovery.DiscoveryClient;
import org.springframework.http.HttpStatus;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.util.UriComponentsBuilder;

@SpringBootApplication
public class OrderApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }
}

@RestController
class AvailabilityEndpoint {

    record StockReply(String sku, int available, int servedByPort) {}

    private final DiscoveryClient discoveryClient;
    private final RestClient restClient;

    AvailabilityEndpoint(DiscoveryClient discoveryClient, RestClient.Builder builder) {
        this.discoveryClient = discoveryClient;
        var requestFactory = new SimpleClientHttpRequestFactory();
        requestFactory.setConnectTimeout(1_000);
        requestFactory.setReadTimeout(2_000);
        this.restClient = builder.requestFactory(requestFactory).build();
    }

    @GetMapping("/api/orders/availability/{sku}")
    StockReply availability(@PathVariable("sku") String sku) {
        List<ServiceInstance> instances = discoveryClient.getInstances("inventory-service");
        if (instances.isEmpty()) { // An empty registry result is a normal failure case.
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,
                    "No inventory-service instance found");
        }

        URI uri = UriComponentsBuilder.fromUri(instances.getFirst().getUri())
                .path("/api/inventory/{sku}")
                .build(sku);
        try {
            return restClient.get().uri(uri).retrieve().body(StockReply.class);
        }
        catch (ResourceAccessException failure) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,
                    "I/O failure calling selected inventory-service instance", failure);
        }
    }
}
```

```mermaid
flowchart TD
    A["Order availability request"] --> B["Look up inventory-service"]
    B --> C{"Any instances?"}
    C -->|"No"| D["503 for empty lookup"]
    C -->|"Yes"| E["Build URI from first instance"]
    E --> F["Call inventory directly"]
    F -->|"Stock response"| G["Return availability"]
    F -->|"ResourceAccessException"| H["503 for stock-call I/O failure"]
```
1. An **Order availability request** reaches the endpoint, which runs **Look up inventory-service** against the local directory.
2. **Any instances?** checks whether there is an address to use. If not, **503 for empty lookup** ends the request without attempting a network call.
3. If there is an address, **Build URI from first instance** takes its scheme, host and port and adds the stock path. **Call inventory directly** sends the HTTP request to that address.
4. On a successful stock response, **Return availability** sends the stock fields back to the original caller. If `RestClient` throws `ResourceAccessException`, **503 for stock-call I/O failure** means an address was selected but the HTTP call failed.

The one-second connect timeout and two-second read timeout are example values, not a single deadline for the entire operation. They apply to the stock call, not to Eureka's background requests. The endpoint deliberately tries one instance, once. It does not retry a failed request or handle every kind of upstream response error.

**Key points**
- Add the client starter, set the application name, and point `defaultZone` at the Eureka API.
- Use `DiscoveryClient` to obtain an advertised URI, then make the application call separately.
- Distinguish having no address from having an address that does not work.

## Under the Hood

Three pieces connect the YAML to a running registration. Spring Cloud's `EurekaClientAutoConfiguration` wires `EurekaClientConfigBean` for client behavior and `EurekaInstanceConfigBean` for what the process advertises. Netflix's `ApplicationInfoManager` holds an `InstanceInfo`, the record containing fields such as application name, instance ID, host, port and status. Spring Cloud's `CloudEurekaClient` extends Netflix's `com.netflix.discovery.DiscoveryClient`, which performs the registry HTTP work. That Netflix class is not the Spring Cloud Commons interface you inject into the controller.

Port binding and registration have separate lifecycles. Boot creates the embedded Tomcat in `onRefresh()` but removes its connectors there. The port opens when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after singleton beans are built. Spring Cloud's `EurekaAutoServiceRegistration` is a `SmartLifecycle` and also listens for `WebServerInitializedEvent`, so it can use the actual port when the configured port is `0`. With a fixed port, the configuration already contains the number. An entry in Eureka is not evidence that Boot has finished starting or that the stock endpoint is ready to handle traffic.

The sequence shows one pass through the lab. Both applications can fetch on startup, both can register, and both run their background tasks independently. The diagram follows the inventory registration and the order lookup to make the causal path visible.

```mermaid
sequenceDiagram
    participant Inv as Inventory client
    participant Reg as Eureka server
    participant Ord as Order client
    participant Api as Order endpoint
    participant Stock as Inventory HTTP
    Inv->>Reg: GET apps at startup
    Reg-->>Inv: Initial registry
    Inv->>Reg: POST inventory instance
    Inv->>Reg: PUT lease renewal
    Ord->>Reg: GET apps or delta
    Reg-->>Ord: Registry response
    Api->>Ord: Look up inventory-service
    Ord-->>Api: Cached instances
    Api->>Stock: GET stock for KB-01
    Stock-->>Api: Stock and serving port
    Inv->>Reg: DELETE inventory instance
```
1. The **Inventory client** makes `GET /eureka/apps` during Netflix client initialization because registry fetching is enabled. The **Eureka server** returns the initial registry. This download is independent of publishing inventory's own entry; it may not yet contain the process that requested it. The **Order client** also attempts an initial fetch when it initializes.
2. Spring Cloud's `EurekaAutoServiceRegistration` calls `EurekaServiceRegistry.register`, which sets the local instance to its configured initial status, `UP` by default in this setup. Netflix's `InstanceInfoReplicator` sends changed instance information through the `EurekaHttpClient` transport. The **Inventory client** posts `InstanceInfo` to `/eureka/apps/INVENTORY-SERVICE`. The **Eureka server** stores the record in the in-memory registry managed by `AbstractInstanceRegistry`: a concurrent map keyed by application name, with instance IDs as the keys in each application's map. Each entry holds a `Lease<InstanceInfo>`. A *lease* is a registration whose lifetime is extended by renewals. The record can be `UP` on registration; the first heartbeat does not promote it to `UP`.
3. The **Inventory client** sends a heartbeat, a `PUT` to the application's instance URL, to renew the lease. The default renewal interval is 30 seconds. The Netflix client uses scheduled tasks and background worker executors for renewal and registry refresh, not the servlet thread handling `/api/inventory/{sku}`. If the **Eureka server** reports that the lease is missing, the client can register again. A busy endpoint and a functioning renewal task can therefore coexist.
4. The **Order client** refreshes its copy on a separate schedule, also every 30 seconds by default. It can ask for `/eureka/apps/delta`, the server's rolling window of recent registry changes, rather than download the full `/eureka/apps` response each time. The server does not tailor the delta to order's cached view. The order client can fall back to a full fetch when it cannot reconcile the delta with its local copy. The **Eureka server** builds responses through `ResponseCacheImpl`, which can still serve a cached representation after the underlying registry changes. The order client holds the result as Netflix `Applications`, a collection grouped by application with a lookup index for service names. The server response cache and the client refresh explain why an entry can be visible on the dashboard before the order process can use it. In this lab, allow about a minute for a change to show up, not a one-minute deadline.
5. The **Order endpoint** runs `discoveryClient.getInstances("inventory-service")` on the incoming request thread. The Eureka implementation, `EurekaDiscoveryClient`, calls the Netflix client's `getInstancesByVipAddress` and wraps the results as `EurekaServiceInstance` objects. Here the *VIP address* is Netflix's name for the lookup key, not the IP address the caller will connect to. The **Order client** returns cached instances without issuing a registry HTTP request on that thread. Eureka displays `INVENTORY-SERVICE` on the dashboard, while the lowercase lookup works in the application.
6. The **Order endpoint** uses one returned address to send `GET /api/inventory/KB-01` to **Inventory HTTP**. That inventory process returns the stock and its listening port. This is the synchronous part: the order request waits for the inventory response. A fast local lookup does not make a slow inventory call fast.
7. On normal shutdown the Netflix client stops its scheduled work and attempts to unregister. The **Inventory client** sends a `DELETE` to the instance URL. If the **Eureka server** successfully processes the cancellation, it removes the entry from its registry. The **Order client** can still hold the old address until a later refresh.

The local copy buys isolation from a registry outage. If Eureka becomes unreachable after order has downloaded inventory addresses, order can keep using those addresses while the inventory processes remain reachable. It cannot learn replacements during that time. An order process that starts during the outage has no previously downloaded addresses in this example, so the same request can return 503 on the new process and succeed on an older one.

### See It Yourself

Temporarily add these logging levels to the clients' `application.yml` files. Watch the registry activity while the applications sit idle. Then issue stock requests and notice that each request does not trigger a registry fetch.

```yaml
logging:
  level:
    com.netflix.discovery: DEBUG
    org.springframework.cloud.netflix.eureka: DEBUG
```

In a debugger, put a breakpoint in `InstanceInfoReplicator.run` on inventory and in `EurekaDiscoveryClient.getInstances` on order. The first shows a background pass that can publish changed instance information. The second hits when the order endpoint looks up the cached list. Remove the logging overrides when done; registry debug logs from every process are noisy.

**Key points**
- Spring Cloud configures the instance and coordinates its lifecycle; the Netflix client exchanges registry data.
- Registration, lease renewal, registry refresh and application requests are separate operations.
- The dashboard and the caller's cache can disagree even when both applications are configured correctly.

## When an Entry Misleads You

A registration can be absent, duplicated under the wrong name, overwritten by another instance, or present with an unusable address. Diagnose those as different failures. Changing the heartbeat interval will not fix a misspelled server URL or an unreachable hostname.

### Check Where the Client Registers

`service-url` is a map and `defaultZone` is a key in that map. Treating the key like an ordinary kebab-case Spring property is a common mistake:

```yaml
eureka:
  client:
    service-url:
      default-zone: http://discovery-server:8761/eureka/ # Wrong map key.
```

The intended default entry is not replaced, so the client can still try `http://localhost:8761/eureka/`. That may work on your workstation and fail inside a container, where `localhost` means the container itself. Use the exact key and supply an address reachable from the running client:

```yaml
eureka:
  client:
    service-url:
      defaultZone: "${EUREKA_URL}" # Set a reachable URL ending in /eureka/.
```

For example, `http://discovery-server:8761/eureka/` makes sense if `discovery-server` resolves on the client's network. It is not an address to assume works everywhere.

### Check Which Identity and Address It Publishes

For the fixed-port lab, the default instance ID looks like `devbox:inventory-service:8082`. It works because changing the configured port also changes the ID. A random listening port solves a bind conflict but does not, by itself, solve an ID conflict:

```yaml
server:
  port: 0 # Wrong on its own: two copies can still share an ID ending in :0.
```

On one host, two copies with the same application name and configured port `0` can overwrite the same registry entry. Give each process a distinct ID as well:

```yaml
server:
  port: 0

eureka:
  instance:
    instance-id: "${spring.application.name}:${random.value}" # Distinct per process.
```

Keep identity and reachability separate. Eureka can list two distinct entries and neither may be callable. The client advertises its hostname by default. If the caller cannot resolve that hostname but can route to the instance's IP address, advertise the IP instead:

```yaml
eureka:
  instance:
    prefer-ip-address: true # Use only if callers can reach the advertised IP.
```

This does not change what network the application listens on or make a private container IP reachable from another network. Check the advertised host and port from the caller's environment, not just from the machine where inventory starts.

### Check What Keeps the Entry Visible

```mermaid
flowchart TD
    A["Registered instance stops"] --> B{"Cancellation processed successfully?"}
    B -->|"Yes"| C["Entry removed"]
    B -->|"No"| D["Renewals stop"]
    D --> E["Lease can expire"]
    E --> F{"Eviction runs and is allowed?"}
    F -->|"Yes"| C
    F -->|"No"| G["Entry may remain"]
    C --> H["Caller cache catches up"]
```
1. When a **Registered instance stops**, **Cancellation processed successfully?** distinguishes an explicit removal from a stop that leaves the lease in the registry.
2. On **Yes**, **Entry removed** means Eureka processes the explicit cancellation. The server does not need to wait for missed renewals.
3. On **No**, **Renewals stop**. For example, `kill -9` does not run the application's shutdown code. **Lease can expire** once the server's expiry check considers the record old enough.
4. **Eviction runs and is allowed?** asks whether the server's periodic cleanup can remove that expired lease now. On **Yes**, it reaches **Entry removed**. On **No**, **Entry may remain**, even when the process is gone.
5. After **Entry removed**, **Caller cache catches up** only when a refresh gives the caller a view without the entry. Until then, it can still select the stopped process.

With the default 30-second renewal interval, the configured lease duration is 90 seconds. After a successful renewal, however, Netflix's `Lease` adds the duration when storing the renewal timestamp and again when checking expiry. In practice, the normal expiry check after a renewal uses about twice the configured duration, roughly 180 seconds, before accounting for when eviction runs. Self-preservation, which is enabled by default, can suspend eviction when renewal traffic falls too far across the registry. This protects registrations during network disruptions at the cost of possibly keeping dead entries longer.

A heartbeat is not an application health check. Without health propagation, an instance usually remains `UP` while it can renew, even if Actuator reports it unhealthy. To propagate Actuator health to Eureka, use the Actuator dependency already in the POM and put this in `application.yml`:

```yaml
eureka:
  client:
    healthcheck:
      enabled: true # Report Actuator health to Eureka.
```

Once a `DOWN` update propagates, default discovery lookups no longer return that instance. Decide what should make a copy `DOWN` before enabling this. If every copy includes one shared database in its health result, a database outage can remove every address from discovery at once. At the other extreme, an overloaded inventory process can keep renewing while requests queue and time out. Neither an `UP` record nor a larger registry guarantees spare capacity.

**Key points**
- Check the registry URL, the instance ID and the advertised address independently.
- A clean cancel and lease expiry remove entries on different timelines.
- Decide which health failures should remove an instance before propagating Actuator health.

## What a Eureka Client Is NOT

### A Load Balancer

A load balancer chooses where to send traffic among available instances. The controller's `getFirst()` is just a demonstration choice. Multiple requests can hit the same port while the other copy is idle, and a refresh can change which entry is first. Two entries on the dashboard do not imply that either copy gets half the requests.

```mermaid
flowchart LR
    A["Cached instance list"] --> B["Choose first"]
    B --> C["Call first instance"]
    A --> D["Apply selection policy"]
    D --> E["Call selected instance"]
```
1. The **Cached instance list** provides candidate addresses, not a decision about which one to use.
2. **Choose first** takes the first candidate as the lab does. **Call first instance** sends the request there, regardless of how often that process has already been chosen.
3. **Apply selection policy** is a separate design: code decides which candidate should receive a request. **Call selected instance** uses that decision. Registration does not implement this branch; client-side load balancing is the next lesson.

### A Live Health Probe

An instance returned by a lookup may have crashed since it last renewed or may be too busy to answer. Under load, slow inventory calls keep order requests waiting, and repeatedly selecting the same slow copy compounds the problem. Use timeouts for the direct call, as in the endpoint above. A cached `UP` entry is a reason to try an address, not a reason to wait indefinitely for it.

### A Promise of an Address

The following code compiles but fails with `NoSuchElementException` when the client has no matching instances. A startup race or misspelled service name then looks like a programming error instead of unavailable inventory.

```java
package com.example.order;

import org.springframework.cloud.client.ServiceInstance;
import org.springframework.cloud.client.discovery.DiscoveryClient;

public final class UncheckedInventoryPicker {

    private final DiscoveryClient discoveryClient;

    public UncheckedInventoryPicker(DiscoveryClient discoveryClient) {
        this.discoveryClient = discoveryClient;
    }

    public ServiceInstance pick() {
        return discoveryClient.getInstances("inventory-service").getFirst(); // Wrong: may be empty.
    }
}
```

Check `isEmpty()` first, as `AvailabilityEndpoint` does, and return an explicit 503. Keep that failure distinguishable in your diagnostics from the 503 caused by an instance that was selected but could not be reached.

**Key points**
- Eureka supplies candidate addresses; it does not distribute requests.
- A cached entry can be both `UP` and unusable.
- An empty lookup is an expected outcome worth handling explicitly.

## Putting It All Together

To see what order knows, add `RegistryProbe.java` to `com.example.order` before running the lab. The dashboard answers what the server knows; this route answers what the same discovery interface used by your order endpoint knows. It exposes internal instance IDs and addresses, so leave it out of the deployed application unless you have a specific, access-controlled operational need.

```java
package com.example.order;

import java.net.URI;
import java.util.List;

import org.springframework.cloud.client.discovery.DiscoveryClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class RegistryProbe {

    public record AdvertisedInstance(String instanceId, URI uri) {}

    private final DiscoveryClient discoveryClient;

    public RegistryProbe(DiscoveryClient discoveryClient) {
        this.discoveryClient = discoveryClient;
    }

    @GetMapping("/internal/registry/{serviceId}")
    public List<AdvertisedInstance> instances(@PathVariable("serviceId") String serviceId) {
        return discoveryClient.getInstances(serviceId).stream()
                .map(instance -> new AdvertisedInstance(instance.getInstanceId(), instance.getUri()))
                .toList();
    }
}
```

With `discovery-server` running on port 8761, run these commands in separate terminals from the directory containing both applications:

```bash
mvn -f inventory-service/pom.xml spring-boot:run
mvn -f inventory-service/pom.xml -Dspring-boot.run.arguments=--server.port=8083 spring-boot:run
mvn -f order-service/pom.xml spring-boot:run
```

Check the dashboard at `http://localhost:8761/` for two instances under `INVENTORY-SERVICE` and one under `ORDER-SERVICE`. Then check the order process's directory and make a stock request:

```bash
curl -i http://localhost:8081/internal/registry/inventory-service
curl -i http://localhost:8081/api/orders/availability/KB-01
```

Once the order process has both addresses, the availability response reports 12 units and a `servedByPort` of either 8082 or 8083. Stop the inventory copy that answered with Ctrl+C, then repeat both requests. The diagnostic route may still show the old address briefly; a stock request can fail if it selects that address. Once the caller's view has caught up, subsequent requests use the remaining port. That switch happens because the old entry is no longer in the list, not because the endpoint retried against the other copy.

```mermaid
flowchart TD
    A["Availability request fails"] --> B{"On Eureka dashboard?"}
    B -->|"No"| C["Check name and Eureka URL"]
    B -->|"Yes"| D{"In order registry view?"}
    D -->|"No"| E["Check refresh and client config"]
    D -->|"Yes"| F["Test advertised URI from order network"]
```
1. If the **Availability request fails**, start with **On Eureka dashboard?** to determine whether the service has registered under the expected name.
2. On **No**, **Check name and Eureka URL** before debugging the stock call. Compare `spring.application.name` with the lookup string, and look for registry connection errors pointing to the wrong host or port.
3. On **Yes**, ask **In order registry view?** using the diagnostic route. This separates a server entry from a usable caller entry.
4. On **No**, **Check refresh and client config**. Allow time for propagation after a recent change. If the difference persists, check the order client's Eureka URL, whether fetching is enabled, and whether the instance is reported as `UP`.
5. On **Yes**, **Test advertised URI from order network**. Use the returned host and port with `/api/inventory/KB-01`. A failure there is no longer an empty lookup; investigate name resolution, routing, the listening port, or the endpoint itself.

Keep ordinary tests independent of a running discovery server. Add the following to the configuration for your active test profile. This disables the Eureka client; a test that exercises lookup behavior should supply its own discovery results.

```yaml
eureka:
  client:
    enabled: false # Do not contact a registry in ordinary application tests.
```

**Key points**
- Compare the server's entries with the caller's view before debugging application HTTP.
- Stopping one copy demonstrates a stale-cache window, not automatic retry or failover.
- Keep a live Eureka server out of tests that do not exercise the registry.
