# Running a Eureka Server

You’re moving inventory checks out of `order-service` and into a separate Java application, `inventory-service`. The first local run works because you put `localhost:8081` in the order service’s configuration. Then you start a second inventory process on port `8082`, and the order service still knows only about `8081`.

Each running copy of an application is a *service instance*. Instead of editing the order service every time an inventory instance moves, you want each instance to report its own address to a *registry*: a directory of running instances. The order service can then ask for `inventory-service` by name.

That leaves a practical question: where does the registry run, and how do you know it’s working before you connect either service? You’ll start one copy of Eureka on port `8761`, open its dashboard, and query the same HTTP endpoint that a client uses to read the registry.

The first successful result is an empty list. The more surprising result comes later: after an inventory process crashes, its address can stay in the list for minutes or longer. The server deliberately distinguishes losing contact with a process from knowing that it is gone.

**A Eureka server is a Spring Boot application that holds an in-memory registry of service instances and exposes it over HTTP.**

## One Registry, One Known Address

Eureka removes the need for `order-service` to know every inventory address in advance. It does not remove the need for a known address altogether. Both services need a starting point: the Eureka API at `http://localhost:8761/eureka/` when everything runs on your laptop.

A *registration* is the record an instance sends to Eureka. The record includes an application name, an instance identifier, an advertised host and port, and a status. Two copies of `inventory-service` share an application name but need distinct instance identifiers. The advertised address is where a caller is meant to reach that copy, not necessarily the address from which its registration arrived.

A *Eureka client* is the part of an application that talks to the registry. It can register its own instance, renew that registration, or fetch the list of instances. These are separate jobs. An application can look up other services without advertising itself.

A *standalone server* has no other Eureka server to share records with. Another server that shares registry records is called a *peer*. For this exercise, there is no peer to consult and no reason for `discovery-server` to advertise itself as a business service.

```mermaid
flowchart LR
    I["inventory-service"] -->|"Registers its address"| E["discovery-server"]
    O["order-service"] -->|"Fetches instance records"| E
    E -->|"Returns inventory addresses"| O
    O -->|"Sends an inventory request"| I
```
1. `inventory-service` registers its address with `discovery-server` so other applications can find that particular instance.
2. `order-service` fetches instance records from `discovery-server` rather than keeping a hand-edited list of inventory hosts.
3. `discovery-server` returns the inventory addresses it knows. The registry response is directory data, not a response to an inventory request.
4. `order-service` sends the actual inventory request directly to `inventory-service`. Eureka is not on that call path.

You won’t build the two service applications here. First prove that the directory itself responds. That gives you a useful diagnostic boundary in the next lesson: if the registry endpoint works and a new instance never appears, look at registration rather than debugging the server and client as one system.

If your deployment already provides a stable service address and handles instance selection for you, don’t add Eureka just to give a service a name. Running a separate directory costs you another process to operate, another address to configure, and another view of which instances are available.

**Key points**
- Eureka replaces a list of instance addresses with one known registry address.
- The registry stores instance records; business requests go directly to the chosen service.
- A standalone server has no peer from which to fetch or copy registrations.

## Build and Start the Server

Use Java 25 and Maven 3.9 or later. Create a project directory named `discovery-server`. The build uses Spring Boot `4.2.0` and the Spring Cloud `2026.0.0` *bill of materials*, or BOM: a set of dependency versions you import so the Spring Cloud modules agree on what to use.

Put this in `pom.xml`. A *starter* is a dependency that brings in the libraries needed for a feature. The Eureka server starter supplies the web stack, the Eureka server libraries, and the dashboard templates. You don’t need to add a separate web starter.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>discovery-server</artifactId>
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
            <artifactId>spring-cloud-starter-netflix-eureka-server</artifactId>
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

Create `src/main/java/com/example/discovery/DiscoveryServerApplication.java`. The dependency makes server support available; `@EnableEurekaServer` opts this application into running that server. Without the annotation, having the starter on the classpath is not enough.

```java
package com.example.discovery;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.netflix.eureka.server.EnableEurekaServer;

@SpringBootApplication
@EnableEurekaServer
public class DiscoveryServerApplication {

    public static void main(String[] args) {
        SpringApplication.run(DiscoveryServerApplication.class, args);
    }
}
```

### Configure One Server

Put this in `src/main/resources/application.yml`. The two `eureka.client` flags configure the server application’s *own* client behavior. Neither flag restricts what incoming clients can do.

```yaml
spring:
  application:
    name: discovery-server

server:
  port: 8761

eureka:
  instance:
    hostname: localhost
  client:
    register-with-eureka: false # Do not advertise the server as a service.
    fetch-registry: false # There is no peer registry to download.
    service-url:
      defaultZone: http://${eureka.instance.hostname}:${server.port}/eureka/
```

Both flags default to `true`. Leaving them on for a single-server exercise can produce connection errors while the server starts or a self-registration that makes the registry harder to read. The `defaultZone` entry explicitly points the server’s Eureka configuration at itself rather than leaving it to the default URL. The two flags still disable registration and fetching by this application.

The spelling of `defaultZone` matters. `service-url` is a configuration property, but `defaultZone` is a key in a map. Spring can bind different spellings of property names; it doesn’t turn an arbitrary map key into the one Eureka looks up. Here is the wrong spelling:

```yaml
eureka:
  client:
    service-url:
      default-zone: http://localhost:8761/eureka/ # Wrong map key.
```

That mistake can hide on a laptop because Eureka’s default URL already points to `http://localhost:8761/eureka/`. If you change ports, the misspelled entry can leave a client using the old default. Use the exact `defaultZone` spelling shown in `application.yml`. Port `8761` is a convention, not a requirement, but any client that uses a different registry address must be told where to go.

```mermaid
flowchart TD
    P["Maven build"] -->|"Supplies server libraries"| A["DiscoveryServerApplication"]
    A -->|"Enables the server"| R["Standalone registry"]
    Y["application.yml"] -->|"Sets port and disables peer fetch"| R
    R -->|"Serves the human view"| D["Dashboard at /"]
    R -->|"Serves instance records"| H["HTTP API at /eureka/apps"]
```
1. The `Maven build` resolves the Eureka server starter and puts the server libraries on the classpath for `DiscoveryServerApplication`.
2. `DiscoveryServerApplication` uses `@EnableEurekaServer` to activate the `Standalone registry`.
3. `application.yml` sets port `8761` and disables the `Standalone registry` application’s own registration and registry fetch.
4. The `Standalone registry` serves the `Dashboard at /` for a person inspecting the server.
5. The `Standalone registry` serves the `HTTP API at /eureka/apps` for clients and diagnostic commands.

### Check Both Views

From the project directory, check that Maven is using Java 25, then start the application:

```bash
mvn --version
mvn spring-boot:run
```

Open `http://localhost:8761/`. With no clients running, **Instances currently registered with Eureka** should say **No instances available**. That is the expected starting state, not an error.

In a second terminal, query the registry API. The `Accept` header asks for JSON; a plain `curl` request without that header gets XML.

```bash
curl -i -H 'Accept: application/json' http://localhost:8761/eureka/apps
```

Look for an HTTP `200` response and no registered applications. If the connection is refused, start with the console running Maven: the server may not have started, or something else may already be using `8761`. If the dashboard loads but your API request returns `404`, check that you asked for `/eureka/apps`, not `/apps`. The dashboard and the registry endpoints have different paths.

**Key points**
- Import the Spring Cloud BOM, add the server starter, and opt in with `@EnableEurekaServer`.
- Set both client flags to `false` in a standalone server; incoming client operations still work.
- Use `defaultZone` exactly as written and check the dashboard and the HTTP API separately.

## Under the Hood

### From the Annotation to the Listening Port

`@EnableEurekaServer` imports `EurekaServerMarkerConfiguration`. That configuration contributes a marker bean: an object whose presence tells `EurekaServerAutoConfiguration` that the application opted in. A *bean* is an object Spring creates and manages. This separates “the Eureka server code is available” from “run a Eureka server here.”

`SpringApplication.run` refreshes the Spring context, the container that creates and wires those beans. Boot creates embedded Tomcat during `onRefresh()`, but temporarily removes its connectors. A *connector* is the part of Tomcat that accepts network connections. Creating Tomcat and opening port `8761` are therefore separate events.

Spring then builds the remaining non-lazy singleton beans, the objects shared for the lifetime of this application context. The Eureka server configuration supplies an `InstanceRegistry`, Spring Cloud’s extension of Netflix Eureka’s `PeerAwareInstanceRegistryImpl`. The port opens when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after the singletons have been built.

Eureka also has its own initialization work. `EurekaServerInitializerConfiguration` starts that work on a separate thread and calls `EurekaServerBootstrap.contextInitialized`. The bootstrap prepares the registry for traffic. On a standalone server there is no downloaded peer list to seed it with. Because the initializer starts a thread rather than doing all the work on the caller’s thread, a listening port alone isn’t proof that the registry API is ready. Use the API response as your check.

### From a Registration to a Read

Once an inventory client exists, it can send `POST /eureka/apps/INVENTORY-SERVICE`. The uppercase path segment is the Eureka application name. The diagram separates the HTTP endpoints, the registry, and the response cache so you can see why a successful write and a visible read are not the same event.

```mermaid
sequenceDiagram
    participant Inv as Inventory
    participant API as API
    participant Reg as Registry
    participant Cache as Cache
    participant Ord as Orders
    Inv->>API: POST instance record
    API->>Reg: Register instance
    Reg->>Cache: Invalidate affected entries
    API-->>Inv: 204 No Content
    Inv->>API: PUT lease renewal
    API->>Reg: Renew lease
    API-->>Inv: 200 OK
    Ord->>API: GET apps
    API->>Cache: Read registry response
    Cache-->>API: Return registry snapshot
    API-->>Ord: 200 with snapshot
```
1. `Inventory` posts its instance record to `API`. Netflix Eureka’s `ApplicationResource.addInstance` handles the registration.
2. `API` asks `Registry` to register it. The in-memory registry uses concurrent maps: an application name identifies a set of instances, and an instance identifier identifies a lease within that set. A *lease* holds the instance record and the timing information used to decide whether it has gone quiet for too long.
3. `Registry` invalidates affected entries in `Cache`. The cache stores already-built registry responses so the server doesn’t have to walk the maps and serialize the same list for every caller. Invalidation does not immediately replace a copy already held in the read-only cache.
4. `API` returns `204 No Content` to `Inventory`. The write was accepted; that response makes no promise that every reader has the new address yet.
5. `Inventory` later sends `API` a `PUT` for its application and instance identifier. This periodic renewal is called a *heartbeat*.
6. `API` asks `Registry` to renew the matching lease. `InstanceResource.renewLease` handles the HTTP operation; the registry updates timing on the existing record rather than requiring the client to send a full registration again.
7. `API` returns `200 OK` to `Inventory` for the known lease. If the registry has no matching record, the response is `404`, and the Eureka client registers again. That is how running services can refill an empty registry after a server restart.
8. `Orders` sends `GET /eureka/apps` to `API` to fetch the registry. `ApplicationsResource.getContainers` handles the full-list request.
9. `API` reads from `Cache`, implemented by `ResponseCacheImpl`. With the read-only cache enabled by default, an existing cached response can be served even after a registry write.
10. `Cache` returns a registry snapshot to `API`. A periodic cache task refreshes read-only entries from the underlying cache; on a miss, the underlying cache builds a response from the registry.
11. `API` returns the snapshot to `Orders` with `200`. The snapshot is what the server could serve at that moment, not a fresh probe of every listed process.

Tomcat request threads handle registrations, renewals, and reads. Separate timer tasks refresh cached responses and scan for expired leases. Keeping those jobs separate avoids making every registry request pay for a full rebuild or an expiry scan. It also creates intervals during which the registry, its cached response, and a caller’s local copy can disagree.

A cleanly stopping client can send a cancellation. The server removes the record when it processes that request, although cached copies can still list it. A process that crashes sends no cancellation. First it has to miss renewals long enough to become eligible for removal; then the eviction task, which removes expired entries, must get a chance and permission to act.

### See It Yourself

Set breakpoints in `EurekaServerAutoConfiguration`, `EurekaServerBootstrap.contextInitialized`, and `WebServerStartStopLifecycle.start` if you want to inspect startup. Set a breakpoint in `ApplicationsResource.getContainers`, then run the JSON `curl` request. The API breakpoint should fire even on an empty registry; loading the dashboard is not the same request.

Keep the API breakpoint for the next lesson, and add one in `ApplicationResource.addInstance` when you start the first client. Resume execution after inspecting the registration, then repeat the GET. A cached response can still be older than the registration you just watched. Don’t use time spent paused in a debugger to measure heartbeat or cache behavior.

**Key points**
- `@EnableEurekaServer` supplies the marker that activates server auto-configuration.
- A registration writes an in-memory lease; a heartbeat renews it; a cancellation removes it.
- The registry holds current records, while the HTTP API can serve a cached view.
- A listening port and a successful registry GET do not prove Eureka has finished initializing; the GET is an HTTP smoke check.

## When a Dead Instance Stays Listed

Say `inventory-service` on `8081` crashes just after sending a heartbeat. You refresh the dashboard ninety seconds later and still see it. Before you change a setting, separate three questions: has the lease become eligible for eviction, is eviction allowed, and is the view you’re reading current?

### The Clocks Measure Different Things

| Setting | Default | What it controls |
|---|---:|---|
| `eureka.instance.lease-renewal-interval-in-seconds` | 30 seconds | How often a registering client sends a heartbeat |
| `eureka.instance.lease-expiration-duration-in-seconds` | 90 seconds | The lease duration the client advertises |
| `eureka.server.eviction-interval-timer-in-ms` | 60,000 ms | How often the server runs its eviction task |
| `eureka.server.response-cache-update-interval-ms` | 30,000 ms | How often the server refreshes read-only cached responses |
| `eureka.client.registry-fetch-interval-seconds` | 30 seconds | How often a fetching client updates its local registry view |

Set the renewal and expiration values on the service that registers, not in `discovery-server` to try to change every client. In Eureka’s lease implementation, renewal stores a timestamp already advanced by the lease duration, and the expiry check adds the duration again. For a lease that has been renewed, that makes the effective expiry about twice the advertised 90 seconds. The next eviction scan still has to run.

New entries also take time to spread. If a registration just misses the server’s cache refresh and the updated response just misses a caller’s next fetch, the two default intervals can put visibility close to a minute after registration. That is an illustration of how the clocks combine, not a deadline. Slow work and network failures can extend the delay.

### Why the Server May Choose Not to Evict

*Self-preservation* is Eureka’s policy of retaining expired records when it receives too few renewals. It is enabled by default. If a network failure separates Eureka from many otherwise healthy services, deleting every quiet registration would remove addresses that callers on the other side of the failure might still be able to use.

The server compares its recent renewals per minute against a threshold. The default fraction of expected renewals is `0.85`, set by `eureka.server.renewal-percent-threshold`. With self-preservation enabled, expiration is allowed only when the observed count is **above** the threshold, not when it merely equals it.

```mermaid
flowchart TD
    T["Eviction task runs"] --> S{"Self-preservation enabled?"}
    S -->|"no"| E["Check for expired leases"]
    S -->|"yes"| N{"Positive threshold and renewals above it?"}
    N -->|"yes"| E
    N -->|"no"| K["Skip expiration this pass"]
    E --> R["Remove selected expired entries"]
```
1. `Eviction task runs` starts a scheduled pass. The task is independent of the request that last renewed a lease.
2. `Self-preservation enabled?` checks whether the server should apply its renewal guard. If not, the pass proceeds to `Check for expired leases`.
3. If the guard is enabled, `Positive threshold and renewals above it?` checks both conditions. Only if both are true does the pass reach `Check for expired leases`.
4. A nonpositive threshold or a count at or below the threshold leads to `Skip expiration this pass`. The registry can retain stale addresses, and the dashboard can warn that Eureka may still list instances it hasn’t heard from.
5. `Check for expired leases` looks for leases that are old enough to remove. `Remove selected expired entries` applies that pass’s removals; the pass does not make an unexpired lease eligible, nor does it refresh every caller’s cached copy.

Small registries make this rule especially visible. At bootstrap, when the peer sync yields zero records, Spring Cloud seeds the expected client count with one. The periodic threshold calculation uses a count of registrable instances without adding that extra one, so the example below applies while the bootstrap adjustment is still reflected in the threshold. With one `order-service` and two inventory instances, it expects renewals as if four clients were running. At two renewals per minute each, the threshold is truncated from `8 × 0.85` to `6`. Three healthy clients send about `6` renewals per minute, and `6` is not above `6`. A laptop can therefore demonstrate the expiry guard without a dramatic outage.

### Make a Local Experiment, Not a Production Default

The wrong fix for a retained entry is to shorten only the eviction interval and expect that to override self-preservation. This configuration schedules more checks but leaves the guard in place:

```yaml
eureka:
  server:
    eviction-interval-timer-in-ms: 5000 # More passes, same renewal guard.
```

For a local experiment, append this second document to the original `application.yml`. A *profile* is a named set of settings Spring applies only when you activate it. Use the `local` profile to isolate the change from the normal server configuration.

```yaml
---
spring:
  config:
    activate:
      on-profile: local

eureka:
  server:
    enable-self-preservation: false # Local expiry experiment only.
    eviction-interval-timer-in-ms: 5000
```

```bash
mvn spring-boot:run -Dspring-boot.run.profiles=local
```

When you have a client running, compare a clean shutdown with abruptly stopping the process so it can’t send a cancellation. With the profile active, a crashed instance still has to outlive its lease before a five-second pass can remove it. The dashboard can still show a warning, but now it warns that self-preservation is off.

Keep the default protection for ordinary runs. Under load, shorter heartbeat intervals add renewal requests in proportion to the number of instances; more frequent fetches add registry reads, and tighter cache refreshes add work on the server. None of these changes makes a registry lookup prove that an instance can serve the next request. Tune only after locating the delay you mean to change.

**Key points**
- A 90-second configured lease is not a 90-second removal guarantee.
- Self-preservation can retain expired entries; more frequent scans do not override it.
- Use a local profile for expiry experiments and keep the default protection for shared environments.

## What a Eureka Server Is NOT

```mermaid
flowchart TD
    E["Eureka server"] -->|"Returns an address"| A["Not a proxy"]
    E -->|"Stores leases in memory"| B["Not a database of record"]
    E -->|"Serves cached records"| C["Not a live health oracle"]
```
1. `Eureka server` returns an address, which is why it is `Not a proxy`: the caller connects to the service itself.
2. `Eureka server` stores leases in memory, which is why it is `Not a database of record`: a standalone restart loses the registry until clients rebuild it.
3. `Eureka server` serves cached records, which is why it is `Not a live health oracle`: a record can survive a crash long enough for a caller to try a dead address.

### It Is Not a Proxy

A *proxy* accepts a request and forwards it to another process. Eureka answers directory requests; it does not forward `order-service`’s inventory calls. Registering `localhost:8081` can succeed from a container even though that address is wrong for consumers in other containers: their `localhost` refers to themselves. Inspect the advertised address from where the caller runs, not just from where the server runs.

### It Is Not a Database of Record

A *database of record* holds information you expect to preserve and recover. This standalone registry starts empty after a restart. Clients recreate their records when they register again, including after a heartbeat receives `404`. Store configuration and business data elsewhere. An instance record may carry small descriptive fields, but those fields have the same lifetime as the registration.

### It Is Not a Live Health Oracle

A registry status such as `UP` is a reported state, not proof that the next inventory request will succeed. An inventory application can lose access to its database while its Eureka client still sends heartbeats. A broken network path can also make an address unreachable from one caller but usable from another. Treat a discovered address as a candidate, and keep normal request timeouts and error handling.

Two callers can hold different cached lists at the same moment. That is not *strong consistency*, which would make reads reflect a single up-to-date order of completed writes. Eureka’s cached views favor answering without coordinating every read. That trade is useful for addresses that change over time, but it is the wrong contract for facts such as whether an order was paid.

**Key points**
- Eureka does not forward service traffic or fix an unreachable advertised address.
- A standalone registry rebuilds from client registrations, not durable storage.
- A listed instance is a candidate for a request, not a guarantee of success.

## Putting It All Together

Your completion check for this lesson is modest: start `discovery-server`, see an empty dashboard, and get `200` from `/eureka/apps`. You do not need to add a fake registration to prove that the standalone setup works. Leave the server running so the first real client has somewhere to register in the next lesson.

Once you have started that client, query its application by name. The same URL returning `404` *before* any inventory instance has registered is expected.

```bash
curl -i -H 'Accept: application/json' \
  http://localhost:8761/eureka/apps/INVENTORY-SERVICE
```

```mermaid
flowchart TD
    A["Query /eureka/apps"] --> B{"Registry API responds?"}
    B -->|"no"| C["Check process, port and path"]
    B -->|"yes"| D{"Expected application listed?"}
    D -->|"no"| E["Check client registration"]
    D -->|"yes"| F["Read host, port and status"]
    F --> G{"Instance stopped?"}
    G -->|"yes"| H["Check lease, guard and cache"]
    G -->|"no"| I["Test address from caller"]
```
1. `Query /eureka/apps` starts with the server’s API rather than a failing business request.
2. `Registry API responds?` asks whether you got a successful registry response. If not, `Check process, port and path` before blaming service discovery.
3. If the API responds, `Expected application listed?` compares its records with what you actually started. An empty registry is right when no client is running.
4. If an application should be there but is missing, `Check client registration`: look for the client starter, the registry URL, and network reachability from the registering application.
5. If the application is listed, `Read host, port and status` in the record. Finding the name proves less than finding the address you expected.
6. `Instance stopped?` separates an old record from an address that ought to work now.
7. If it stopped, `Check lease, guard and cache`: distinguish cancellation from expiry, inspect the dashboard warning, and account for cached views.
8. If it’s still running, `Test address from caller`. A reachable registry does not imply a reachable inventory process.

The sample does not configure authentication. Anyone who can reach it can read the registry and submit registrations, so keep this setup on a trusted, private network. For a laptop-only run, you can restrict the listener to the local machine by adding `address` under the existing `server` block:

```yaml
server:
  port: 8761
  address: 127.0.0.1 # Use only when clients share the host network.
```

That restricts which network connections can reach the server; it does not authenticate clients. Don’t use the loopback setting if clients must connect from another host or from containers with their own network. Shared deployments need deliberate access controls and a plan for what happens when the single server goes down.

For now, keep the normal settings, confirm the empty API response, and note the exact URL that your clients will use. Next, register `inventory-service` and `order-service` and watch this same directory fill with records you can verify.

**Key points**
- An empty dashboard and `200` from `/eureka/apps` are the expected first result.
- When discovery fails, check the registry, the instance record, and direct reachability in that order.
- Keep the sample private; it does not authenticate registry reads or writes.
