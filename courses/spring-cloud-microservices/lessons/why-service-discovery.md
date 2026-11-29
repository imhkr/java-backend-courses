# Why Service Discovery?

Your shop has two services. `order-service` runs on port 8081 and calls `inventory-service` on port 8082 before it accepts an order. On your laptop the address of inventory is `http://localhost:8082`, you put it in `application.yml`, and everything works.

Then you deploy. Inventory gets its own machine, so you change the URL. A sale is coming, so you start a second copy of inventory, and `order-service` ignores it because its configuration holds exactly one address.

A week later the first machine is replaced overnight. The new one has a different IP address. Orders fail until someone edits a file and restarts `order-service`.

With service discovery, `order-service` stops asking "what is the address of inventory?" at deploy time. It asks at run time, for the name `inventory-service`, and gets back the copies currently registered: the second one shows up by itself and the replaced machine drops off the list.

**Service discovery is the practice of finding the network addresses of a service's running instances by its logical name, at the moment you need them.**

## Why Fixed Addresses Break

Here is the "before" version of `order-service`. Nothing is wrong with the Java; it only needs `spring-boot-starter-restclient` on the classpath. The weakness is where the address comes from.

```java
package com.example.order;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class FixedAddressInventoryClient {

    public record Stock(String sku, int available, int servedByPort) {}

    private final RestClient restClient;

    public FixedAddressInventoryClient(RestClient.Builder builder,
            @Value("${inventory.base-url}") String baseUrl) {
        this.restClient = builder.baseUrl(baseUrl).build();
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

Externalizing the URL is better than hardcoding it, and for a database or a third-party payment API it is often all you need. Those addresses are stable and someone else keeps them stable. Your own services behave differently.

### Instances Move

When a service runs in containers or on autoscaled virtual machines, its IP address is assigned when it starts. A redeploy, a node failure or a routine patch gives you a new one. Any address written down before the restart is now stale.

### Instances Multiply

You run more than one copy of a service for capacity and to survive the loss of one. A single `base-url` property names a single destination. You can put a list of addresses in configuration, but then every scale-up means editing the configuration of every caller.

### Instances Die Quietly

A crashed process does not remove itself from your YAML. Callers keep sending requests to it and keep timing out. Something has to notice that the instance stopped responding and take it out of rotation.

Multiply these three problems by the number of caller and callee pairs in your system. With two services you can manage addresses by hand. With fifteen, each calling several others and each running a changing number of copies, a hand-maintained list falls out of date quickly.

## What a Service Registry Does

The usual answer is a **service registry**: a process that keeps a table of service names and the instances currently serving each name. Every other service knows one stable address, the registry's, and learns the rest from it.

The registry supports a small set of operations:

- **Register**: an instance starts and reports its name, host and port.
- **Heartbeat**: the instance keeps confirming that it is still there.
- **Deregister**: the instance says goodbye during a clean shutdown.
- **Lookup**: a caller asks for all instances of a name.

```mermaid
sequenceDiagram
    participant I as inventory-service
    participant R as Registry
    participant O as order-service
    I->>R: register (inventory-service, host, 8082)
    loop while running
        I->>R: heartbeat
    end
    O->>R: where is inventory-service?
    R-->>O: list of live instances
    O->>I: GET /api/inventory/KB-01
```

The diagram shows that the registry only hands out addresses. The actual request goes straight from `order-service` to `inventory-service`.

### Leases Handle the Quiet Deaths

A clean shutdown can deregister. A crash, a pulled cable or a frozen JVM cannot. So a registry does not treat registration as permanent. It grants a **lease** that expires unless a heartbeat renews it.

You can see the whole idea in a few lines of plain Java. This is a teaching sketch, not something to deploy.

```java
package com.example.registry;

import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

public class LeaseRegistry {

    private record Key(String service, URI uri) {}

    private final Map<Key, Instant> expiresAt = new ConcurrentHashMap<>();
    private final Clock clock;
    private final Duration lease;

    public LeaseRegistry(Clock clock, Duration lease) {
        this.clock = clock;
        this.lease = lease;
    }

    /** The first call registers the instance. Later calls renew it. */
    public void heartbeat(String service, URI uri) {
        expiresAt.put(new Key(service, uri), clock.instant().plus(lease));
    }

    public void deregister(String service, URI uri) {
        expiresAt.remove(new Key(service, uri));
    }

    public List<URI> lookup(String service) {
        Instant now = clock.instant();
        return expiresAt.entrySet().stream()
                .filter(entry -> entry.getKey().service().equals(service))
                .filter(entry -> entry.getValue().isAfter(now))
                .map(entry -> entry.getKey().uri())
                .toList();
    }
}
```

The lease length is a trade-off. A short lease removes dead instances quickly, but a brief network hiccup or a long garbage collection pause can evict a healthy one. A long lease tolerates hiccups and leaves dead addresses around for longer.

### The List Is Always a Little Old

Between a crash and the lease expiring, the registry still lists the dead instance. If callers cache the list, which they should, the stale window grows by the cache lifetime. Your calling code therefore needs timeouts, and often a retry against another instance, even with a registry in place.

## Client-Side and Server-Side Discovery

A registry can be used in two ways, and the difference is who picks the instance.

### Client-Side Discovery

The caller fetches the list of instances and chooses one itself. There is no extra network hop, and the caller can apply its own selection rules. The price is that every caller needs discovery logic, usually through a library in the application. Spring Cloud with Netflix Eureka works this way.

### Server-Side Discovery

The caller sends the request to a fixed address, such as a load balancer or a platform-provided DNS name, and that component picks the instance. Your application code stays unaware. The price is that you depend on that infrastructure being there and configured. A Kubernetes Service is the common example.

```mermaid
flowchart LR
    subgraph ClientSide["Client-side"]
        O1["order-service"] -- lookup --> R1[("Registry")]
        O1 -- request --> I1["inventory instance"]
    end
    subgraph ServerSide["Server-side"]
        O2["order-service"] -- request --> LB["Load balancer"]
        LB -- forwards --> I2["inventory instance"]
    end
```

In the left half the caller makes the choice, and in the right half the request passes through a middleman that makes it.

Neither is better everywhere. If you run on a platform that already gives every service a stable name, you may not need a registry of your own. A later lesson in this chapter compares those options.

## The System You Will Build

The rest of this chapter turns the two-service shop into a system that finds itself. Names and ports stay the same throughout.

| Application | Port | Role |
|---|---|---|
| `discovery-server` | 8761 | Eureka server, the registry |
| `inventory-service` | 8082 and 8083 | Two instances answering stock queries |
| `order-service` | 8081 | Caller that looks inventory up by name |

Eureka is a registry originally built at Netflix. Spring Cloud Netflix wraps it so that a server is an ordinary Spring Boot application, and a client is any Spring Boot application with one starter on the classpath. The examples use Java 25, Spring Boot 4.2 and Spring Cloud 2026.0.

You will start the server in the next lesson, then register both services. `order-service` will drop its `inventory.base-url` property and keep only one address: the registry's.

## What Service Discovery Is NOT

### It Is Not Load Balancing

Discovery answers "which instances exist?". Load balancing answers "which one gets this request?". They are usually used together, which is why they blur, but you can have either without the other.

### It Is Not Health Monitoring

A heartbeat proves that a process can still send a heartbeat. It does not prove that the instance can reach its database or answer correctly. You can feed health information into a registry, but you still need monitoring and alerting of your own.

### It Is Not a Guarantee That a Call Will Succeed

The list can contain an instance that died seconds ago. A registry narrows the chance of calling a dead address. It does not remove the need for timeouts and error handling.

### It Is Not an API Gateway

A gateway is the front door for traffic coming from outside your system. Discovery is how services inside the system find each other. A gateway often uses the registry to find its targets, but it solves a different problem.

## Putting It All Together

Before you add a registry, ask how your service addresses change today. The answer decides whether discovery pays for itself.

If you deploy two services to two machines that keep their names for years, DNS and a configuration property are enough. Adding a registry gives you one more thing to run, secure and watch.

If instances come and go, the calculation flips. Picture the same overnight machine replacement from the opening. The old instance stops sending heartbeats and its lease runs out. The new instance starts and registers under the name `inventory-service`. `order-service` refreshes its copy of the list and starts calling the new address. Nobody edits a file.

Notice what you had to give up to get that. There is now a component that every service depends on, so you must think about what happens when it is unavailable. The list is eventually correct, not instantly correct, so a few requests during a change may hit the wrong place. Design your calls as if the address you were handed might be stale, because sometimes it is.

When you read the next two lessons, keep the four operations in mind: register, heartbeat, deregister and lookup. Every Eureka setting you meet controls how often one of them happens or how long its result is trusted.
