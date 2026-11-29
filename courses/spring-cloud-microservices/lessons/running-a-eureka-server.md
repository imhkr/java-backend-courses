# Running a Eureka Server

You have decided that `order-service` should find `inventory-service` by name. That needs a registry, and the registry has to be running before anyone can ask it anything.

Without a framework, this would be a project of its own: an HTTP API for registration, a lease table, an expiry job, a dashboard and a story for running more than one copy.

With Spring Cloud Netflix, the registry is a Spring Boot application with one starter, one annotation and about a dozen lines of YAML. You can have it running in a few minutes.

The part worth your time comes afterwards. Eureka makes choices that surprise people, such as refusing to remove an instance you have just killed. Those choices make sense once you know what the server is protecting against.

**A Eureka server is a Spring Boot application that holds an in-memory registry of service instances and exposes it over HTTP.**

## Creating the Server Project

Create a project named `discovery-server`. Two things matter in the build: the Spring Cloud BOM, which picks compatible versions, and the Eureka server starter.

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

The starter brings the web server, the dashboard templates and the Eureka libraries with it, so you do not add a web starter yourself.

Next, the application class:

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

`@EnableEurekaServer` is what turns the application into a registry. The starter on the classpath is not enough on its own.

## Configuring a Standalone Server

A Eureka server is also able to act as a Eureka client. That is how several servers form a cluster: each registers with the others and copies their registrations. With only one server, that client behaviour has nothing useful to do, so you switch it off.

Put this in `src/main/resources/application.yml`:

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
    register-with-eureka: false
    fetch-registry: false
    service-url:
      defaultZone: http://${eureka.instance.hostname}:${server.port}/eureka/
```

### What Each Setting Does

- `server.port: 8761` is the conventional Eureka port. Clients assume `http://localhost:8761/eureka/` when you tell them nothing else.
- `register-with-eureka: false` stops the server from listing itself as an application.
- `fetch-registry: false` stops it from downloading a copy of the registry from a peer.
- `service-url.defaultZone` points back at this server, so no leftover default points somewhere unexpected.

Both flags default to `true`. If you leave them on with a single server, you see connection errors or a self-registration that adds noise while you are trying to learn what the registry contains.

Write `defaultZone` exactly like that, in camel case. It is a key in a map, not a regular property name, so Spring's relaxed binding does not translate `default-zone` into it.

### Start It and Look Around

Run `mvn spring-boot:run` and open `http://localhost:8761/`. You get the Eureka dashboard. The section to watch is **Instances currently registered with Eureka**, which says **No instances available** for now.

The dashboard is for humans. Clients use the REST API under `/eureka/`, which you can query too:

```bash
curl -H 'Accept: application/json' http://localhost:8761/eureka/apps
```

Without the `Accept` header you get XML. Once services register, `GET /eureka/apps/INVENTORY-SERVICE` shows the instances of one application. This is the fastest way to check what the server really knows when a lookup returns something you did not expect.

## How the Registry Behaves

The registry lives in memory. There is no database to set up, and a restarted standalone server begins empty. It fills up again because a client whose heartbeat is not recognised registers again.

```mermaid
stateDiagram-v2
    [*] --> Registered: register
    Registered --> Registered: heartbeat renews lease
    Registered --> Removed: clean shutdown cancels
    Registered --> Expired: heartbeats stop
    Expired --> Removed: eviction task runs
    Expired --> Expired: self-preservation holds it
```

The diagram shows two ways out of the registry: a polite cancel that acts at once, and an expiry that the server may delay or refuse to act on.

### The Timings That Matter

| Property | Default | Controls |
|---|---|---|
| `eureka.instance.lease-renewal-interval-in-seconds` | 30 | How often a client sends a heartbeat |
| `eureka.instance.lease-expiration-duration-in-seconds` | 90 | How long the lease lasts without one |
| `eureka.server.eviction-interval-timer-in-ms` | 60000 | How often expired leases are removed |
| `eureka.server.response-cache-update-interval-ms` | 30000 | How often the server refreshes its read cache |
| `eureka.client.registry-fetch-interval-seconds` | 30 | How often a client downloads changes |

Note where each one is set. The `eureka.instance.*` values belong in the registering service, not in the server. The `eureka.server.*` values belong in the server.

These delays stack. A new instance registers quickly, but a caller sees it only after the server's response cache refreshes and the caller's next fetch happens. That can be close to a minute.

Removal of a crashed instance is slower than the 90 seconds suggests. The Eureka source code documents a quirk in lease renewal that makes the effective expiry twice the configured duration. The eviction task then runs on its own schedule. Do not design anything that assumes a dead instance disappears quickly.

## Self-Preservation

Sooner or later you kill an instance, wait several minutes and find it still listed. A red banner on the dashboard says that Eureka may be claiming instances are up when they are not. This is **self-preservation**, and it is on by default.

### The Reasoning

Suppose the server suddenly stops receiving heartbeats from many instances at once. Did they all crash? It is more likely that something between them and the server broke, while the services themselves are fine and still able to call each other. Deleting them would turn a partial network problem into a total loss of addresses.

So the server counts the heartbeats it receives per minute and compares that with a threshold, which by default is 85 percent of what it expects (`eureka.server.renewal-percent-threshold: 0.85`). If the count is not above the threshold, the server stops expiring leases.

### Why It Triggers on Your Laptop

With hundreds of instances, losing one barely changes the percentage. With three, losing one removes a third of all heartbeats.

A standalone Spring Cloud server is stricter still, because by default it counts one more expected client than has actually registered. With one `order-service` and two inventory instances, it expects heartbeats as if there were four clients. The threshold comes to 6 per minute, three healthy instances send 6, and 6 is not above 6. Expired leases are simply not removed.

For local development you can turn the protection off:

```yaml
eureka:
  server:
    enable-self-preservation: false
    eviction-interval-timer-in-ms: 5000
```

Removal still waits for the lease to expire, so it is not instant. Put this in a development profile only. The dashboard still shows a banner, this time warning that self-preservation is off. In production, leave it enabled unless you have understood the failure you are accepting. A later lesson in this chapter returns to production setup, including running more than one server.

## What a Eureka Server Is NOT

### It Is Not a Proxy

Requests from `order-service` to `inventory-service` never pass through the server. It hands out addresses and stays out of the data path.

### It Is Not a Database of Record

The registry is in memory and rebuilt from heartbeats. Do not treat it as a place to store configuration or anything you cannot afford to lose. Instances can carry a little metadata, and that is the extent of it.

### It Is Not Strongly Consistent

Two clients can hold different views at the same moment, and with several servers the peers can briefly disagree. Eureka prefers answering with possibly stale data over not answering.

### It Is Not Secured by Default

Anyone who can reach port 8761 can read the registry and register instances. Keep it on a private network. Securing it properly is covered in the security chapter.

## Putting It All Together

Your `discovery-server` is now a small, complete application: one dependency, one annotation and one YAML file. Start it first and leave it running while you work on the other services.

A short routine saves time when something looks wrong. Open the dashboard and check whether the application name appears at all. If it does not, the problem is on the registering side: wrong URL, missing starter or a network block. If it does appear, query `/eureka/apps/{name}` and read the host, port and status, since a listed instance with an unreachable hostname fails just as hard as a missing one.

If a dead instance lingers, look for the red banner before you change timings. Self-preservation is the usual reason, and shortening lease intervals will not override it.

Resist the urge to tune the other intervals early. Every shortcut that makes a laptop feel responsive adds traffic in a large system, and the Spring Cloud documentation advises keeping the default heartbeat interval in production because the server makes assumptions about it.

Next you give the server something to do by registering `inventory-service` and `order-service`.
