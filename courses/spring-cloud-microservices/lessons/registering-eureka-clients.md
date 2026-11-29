# Registering Eureka Clients

Your `discovery-server` is running on port 8761 and its dashboard says there are no instances. `order-service` still reads `inventory.base-url` from a file, so the registry has changed nothing yet.

The change on the application side is small. You add one starter, give the application a name and tell it where the server is.

After that, `inventory-service` announces itself on startup, keeps sending heartbeats and removes itself when it shuts down cleanly. You write no code for any of it.

`order-service` joins the same way and gains something extra: it can ask for all instances of `inventory-service` and call one. Start a second copy of inventory and the list grows without a configuration change in the caller.

**A Eureka client is an application that registers its own instance with the server, downloads the registry, or both.**

## Adding the Client

Both services use the same build setup as the server: the Spring Boot 4.2.0 parent, `java.version` 25 and the `spring-cloud-dependencies` 2026.0.0 BOM. Only the dependencies differ.

```xml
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
```

The client starter auto-configures registration. You do not need an `@Enable...` annotation on the client. The `RestClient` starter matters twice: your own code uses `RestClient`, and the Eureka client can use it to talk to the server.

### Naming and Pointing

Here is `application.yml` for `inventory-service`:

```yaml
spring:
  application:
    name: inventory-service

server:
  port: 8082

eureka:
  client:
    service-url:
      defaultZone: http://localhost:8761/eureka/
```

`spring.application.name` is the logical name other services look up. Set it on every service. Without it the instance registers under a placeholder name that nobody will ask for. Avoid underscores, since the name may end up being used as a hostname in a URL.

The `defaultZone` URL ends in `/eureka/`. If you omit the whole property, the client assumes `http://localhost:8761/eureka/`, which works on a laptop and fails quietly in a deployment. As on the server, spell the key `defaultZone`. A key written as `default-zone` is ignored and the localhost default stays in effect.

### The Service Itself

Nothing here mentions Eureka:

```java
package com.example.inventory;

import java.util.Map;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class InventoryServiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(InventoryServiceApplication.class, args);
    }
}

@RestController
class InventoryController {

    record Stock(String sku, int available, int servedByPort) {}

    private final Map<String, Integer> stock = Map.of("KB-01", 12, "MS-02", 0);
    private final int port;

    InventoryController(@Value("${server.port}") int port) {
        this.port = port;
    }

    @GetMapping("/api/inventory/{sku}")
    Stock stockFor(@PathVariable String sku) {
        return new Stock(sku, stock.getOrDefault(sku, 0), port);
    }
}
```

The `servedByPort` field is there so you can see which instance answered.

Start one instance with `mvn spring-boot:run`, then a second in another terminal:

```bash
mvn spring-boot:run -Dspring-boot.run.arguments=--server.port=8083
```

Refresh the dashboard. You see one application, `INVENTORY-SERVICE`, with two instances. Eureka shows application names in upper case, and your lookups can use the lower case form.

## Looking Up Instances

`order-service` has the same dependencies. Its configuration no longer contains an inventory address:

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

To read the registry, inject Spring Cloud's `DiscoveryClient`. It is an interface from Spring Cloud Commons, so your code does not depend on Eureka types.

```java
package com.example.order;

import java.net.URI;
import java.util.List;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.client.ServiceInstance;
import org.springframework.cloud.client.discovery.DiscoveryClient;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.util.UriComponentsBuilder;

@SpringBootApplication
public class OrderServiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderServiceApplication.class, args);
    }
}

@RestController
class AvailabilityController {

    record Stock(String sku, int available, int servedByPort) {}

    private final DiscoveryClient discoveryClient;
    private final RestClient restClient;

    AvailabilityController(DiscoveryClient discoveryClient, RestClient.Builder builder) {
        this.discoveryClient = discoveryClient;
        this.restClient = builder.build();
    }

    @GetMapping("/api/orders/availability/{sku}")
    Stock availability(@PathVariable String sku) {
        List<ServiceInstance> instances = discoveryClient.getInstances("inventory-service");
        if (instances.isEmpty()) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,
                    "No inventory-service instance registered");
        }
        URI uri = UriComponentsBuilder.fromUri(instances.getFirst().getUri())
                .path("/api/inventory/{sku}")
                .build(sku);
        return restClient.get().uri(uri).retrieve().body(Stock.class);
    }
}
```

Call `http://localhost:8081/api/orders/availability/KB-01`. The response comes from one of the two inventory instances.

Taking `getFirst()` is deliberately naive: it does nothing to spread requests across instances. The next lesson replaces this with client-side load balancing. For now, the point is that the addresses came from the registry.

### Seeing What the Client Sees

The dashboard shows what the server holds. When a lookup misbehaves, you want what `order-service` holds, which can be older. A small diagnostic endpoint in `order-service` shows it:

```java
package com.example.order;

import java.net.URI;
import java.util.List;

import org.springframework.cloud.client.discovery.DiscoveryClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class RegistryViewController {

    public record InstanceView(String id, URI uri) {}

    private final DiscoveryClient discoveryClient;

    public RegistryViewController(DiscoveryClient discoveryClient) {
        this.discoveryClient = discoveryClient;
    }

    @GetMapping("/internal/registry/{serviceId}")
    public List<InstanceView> instances(@PathVariable String serviceId) {
        return discoveryClient.getInstances(serviceId).stream()
                .map(i -> new InstanceView(i.getInstanceId(), i.getUri()))
                .toList();
    }
}
```

Request `/internal/registry/inventory-service` and compare it with the dashboard. A difference that disappears after a short wait is caching. One that stays points to configuration. The endpoint reveals internal addresses, so do not expose it outside your network.

## The Life of a Registration

```mermaid
sequenceDiagram
    participant I as inventory-service
    participant S as discovery-server
    participant O as order-service
    I->>S: register
    loop every 30 seconds
        I->>S: heartbeat
    end
    loop every 30 seconds
        O->>S: fetch registry changes
    end
    O->>I: request using cached address
    I->>S: cancel on clean shutdown
```

The sequence shows that `order-service` calls inventory using its local copy of the registry, which it refreshes in the background, rather than asking the server on every request.

### What the Delays Mean for You

A newly started instance does not appear to callers at once. The server caches its responses and each client fetches on an interval, so allow up to about a minute. If your first request right after startup returns 503, wait and retry before you debug.

The local copy also helps you. If `discovery-server` goes down, `order-service` keeps the addresses it already has. It cannot learn about new ones until the server returns, and a client that starts while the server is down has nothing to work with.

When you stop an instance with a normal shutdown, it cancels its registration. Kill it with `kill -9` and no cancel is sent, so the server has to rely on lease expiry and its self-preservation rules.

## Identity, Addresses and Health

Three settings cause most of the trouble once you leave your laptop.

### Instance ID

Each instance needs a unique ID within its application. Spring Cloud builds it from the hostname, application name and port, for example `myhost:inventory-service:8082`.

That breaks down with random ports. With `server.port: 0`, the ID is built from the configured value `0`, so two instances on one host collide and overwrite each other. Give each one a random suffix:

```yaml
server:
  port: 0

eureka:
  instance:
    instance-id: ${spring.application.name}:${random.value}
```

The controller above would then report `servedByPort` as 0. If you need the real one, read the `local.server.port` property from the `Environment` while handling a request.

### Hostname or IP Address

By default an instance registers its hostname. If other machines cannot resolve that name, which is common with containers, lookups succeed and the calls fail. Register the IP address instead:

```yaml
eureka:
  instance:
    prefer-ip-address: true
```

### Health Status

By default a registered instance is reported as `UP` for as long as heartbeats arrive, even if Actuator says it is unhealthy. You can pass the application's health on to Eureka:

```yaml
eureka:
  client:
    healthcheck:
      enabled: true
```

This needs Actuator on the classpath, and it belongs in `application.yml`. An instance whose health is `DOWN` is then marked that way in the registry, and callers stop receiving it. Think before you enable it: if every instance includes a shared database in its health, one database outage removes all of them from discovery at once.

## What a Eureka Client Is NOT

### It Is Not a Load Balancer

`DiscoveryClient.getInstances` returns a list. Choosing from it is a separate job.

### It Is Not a Live View

You read a cached copy. An instance in the list may have crashed, and a new one may be missing. Set timeouts on your calls and handle connection failures.

### It Is Not a Reason to Skip the Empty Case

`getInstances` can return an empty list: at startup, during a bad deployment or with a misspelled name. Code that calls `getFirst()` without checking throws `NoSuchElementException`, which tells the person reading the log very little.

## Putting It All Together

Run the whole system in order. Start `discovery-server`, then inventory on 8082 and 8083, then `order-service` on 8081. Check the dashboard for `INVENTORY-SERVICE` with two instances and `ORDER-SERVICE` with one. Call the availability endpoint and read `servedByPort`.

Now stop the instance that is answering with Ctrl+C. It cancels its registration, but `order-service` may still hold the old list for a while, so some calls can fail. After the caches catch up, the other port starts answering. You have just watched the stale window from the first lesson.

When registration fails, work through it in this order:

- Does the log show connection errors to the server URL? Check `defaultZone`.
- Is the application on the dashboard under the name you expect? Check `spring.application.name`.
- Is the listed host reachable from the caller? Check `prefer-ip-address`.
- Is the list empty only for a short time after startup? That is the cache delay.

One last habit: keep tests from needing a live registry. Setting `eureka.client.enabled: false` in your test configuration stops the client from trying to contact a server that is not there.
