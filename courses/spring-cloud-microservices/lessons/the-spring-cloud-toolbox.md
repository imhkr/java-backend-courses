# The Spring Cloud Toolbox

When ShopFlow split its first service out of the monolith, the business code took a week. The plumbing took two months. Someone had to answer questions the monolith never asked: where is `inventory-service` running right now, which of its three instances should get this request, where does the payments API key live, and what happens when payments is slow?

The first answers were homemade. Hostnames sat in a properties file that someone edited by hand during every deployment. Each service had its own copy of the database password. A retry loop written in a hurry hammered the payment provider during an outage and got ShopFlow rate-limited for an hour.

Every company that adopts microservices meets the same handful of problems. Spring Cloud is a set of projects that solve them in ways that feel like normal Spring Boot: add a starter, write some `application.yml`, inject a bean.

This lesson is a map. It shows which Spring Cloud project covers which problem in ShopFlow's order platform, what is current in the 2025.1 and 2026.0 release trains, and which older tools you should no longer reach for.

## The problems a distributed system adds

Once the order platform runs as separate processes, these concerns show up whether you plan for them or not:

**Service discovery**
Instances start, stop, and move. Callers need a live list of addresses for a logical name like `inventory-service`.

**Load balancing**
With several instances, someone must pick one per request and skip the unhealthy ones.

**Edge routing**
Clients should see one host, not eight. Authentication, rate limiting, and CORS belong in one place at the edge.

**Configuration**
Eight services times three environments is twenty-four sets of settings. They need one source of truth, audit history, and safe handling of secrets.

**Resilience**
Remote calls need timeouts, retries with backoff, circuit breakers, and fallbacks, applied the same way everywhere.

**Messaging**
Events like `OrderPlaced` need to reach consumers through Kafka or RabbitMQ without each team writing broker-specific code.

**Observability**
One request crosses five services. You need a trace ID that follows it, plus metrics and logs you can correlate.

Spring Cloud covers the first six directly. Observability comes mostly from Spring Boot itself through Micrometer Observation and Micrometer Tracing, which Spring Cloud components plug into.

## What Spring Cloud is

**Spring Cloud is a family of Spring projects, released together as a versioned release train, that implement common distributed-system patterns such as discovery, routing, configuration, and circuit breaking on top of Spring Boot.**

Two words in that definition matter in practice.

"Family" means there is no single Spring Cloud jar. You pick projects: Netflix for Eureka, Gateway, Config, and so on. Many of them share abstractions from Spring Cloud Commons, such as `DiscoveryClient` and the `@LoadBalanced` qualifier, so you can swap Eureka for Consul or Kubernetes without rewriting callers.

"Release train" means the projects are versioned together under a calendar name, and each train is built against a specific Spring Boot line. You import one BOM and never pick individual project versions by hand.

```mermaid
flowchart TB
    Client[Clients] --> GW[Spring Cloud Gateway]
    GW --> ORD[order-service]
    GW --> CAT[catalog-service]
    ORD -->|"@LoadBalanced client"| INV[inventory-service]
    ORD -->|"circuit breaker"| PAY[payment-service]
    ORD -->|"Spring Cloud Stream"| BRK[(Kafka)]
    BRK --> NOT[notification-service]
    EUR[(Eureka server)]
    CFG[(Config Server)]
    ORD -. register / lookup .-> EUR
    GW -. lookup .-> EUR
    INV -. register .-> EUR
    ORD -. fetch config .-> CFG
    GW -. fetch config .-> CFG
```

Every service registers with Eureka and loads its settings from Config Server at startup, the gateway routes by service name, and the order service uses load-balanced, circuit-protected calls plus Kafka events through Spring Cloud Stream.

## Release trains and versions

Release trains used to have London Underground names and now use a `YYYY.minor` number plus a code name. The ones that matter for this course:

**2025.1 (Oakwood)**
Released November 2025. Every project in it moved to version 5.0, built on Spring Framework 7 and Spring Boot 4. The support notes list both Boot 4.0.x and 4.1.x as supported. This is the train this course uses, because our baseline is Boot 4.1.

**2026.0 (Paddington)**
Released November 2026 with projects at 5.1, built on Spring Boot 4.2. If you move to Boot 4.2, move to this train at the same time.

The rule is simple: a release train only works with the Boot line it was built for. Mixing a 2026.0 BOM with Boot 4.1 is the most common source of `NoSuchMethodError` at startup in Spring Cloud projects.

Here is the Maven setup every ShopFlow service shares:

```xml
<parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>4.1.0</version>
    <relativePath/>
</parent>

<properties>
    <java.version>25</java.version>
    <!-- use the latest 2025.1.x service release -->
    <spring-cloud.version>2025.1.0</spring-cloud.version>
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
```

After that, Spring Cloud starters are declared without versions, just like Boot starters.

> **Note:** Use the latest service release of the train (2025.1.x) rather than 2025.1.0. Service releases carry bug and CVE fixes. The 2026.0.0 release notes list CVE fixes for Gateway, Config Server, Eureka, and Kubernetes; check the 2025.1.x service release notes to see which of those apply to your train.

## The projects, one by one

**Spring Cloud Netflix (Eureka)**
A service registry. Each service registers its host and port under its `spring.application.name` and sends heartbeats. Callers ask Eureka for the live instances. It is the only part of the old Netflix stack still shipped; in 2025.1 its client also dropped `RestTemplate` support. Starters: `spring-cloud-starter-netflix-eureka-server` and `spring-cloud-starter-netflix-eureka-client`. Chapter 3.

**Spring Cloud Commons and LoadBalancer**
Commons holds the shared abstractions: `DiscoveryClient`, `ServiceInstance`, and the `@LoadBalanced` qualifier. Spring Cloud LoadBalancer, in `spring-cloud-starter-loadbalancer`, picks an instance on the client side, round-robin by default. In 2025.1 it gained auto-configuration for Spring HTTP interface clients and support for API versioning. Chapter 3.

**Spring Cloud Gateway**
The API gateway: routes, predicates, and filters for auth, rate limiting, retries, and header rewriting. It comes in two flavors. Server Web MVC (`spring-cloud-starter-gateway-server-webmvc`) runs on the servlet stack and suits teams that write blocking code. Server WebFlux (`spring-cloud-starter-gateway-server-webflux`) runs on Reactor Netty. The old artifact names without the `server-webflux` or `server-webmvc` suffix were removed in 2025.1. Chapter 5.

**Spring Cloud Config**
A Config Server that serves properties from Git, a filesystem, Vault, S3, and other backends, keyed by application name and profile. Clients load it with `spring.config.import`. In 2025.1 it moved to Jackson 3. In 2026.0 clients can authenticate to the server with OAuth 2. Chapter 6.

**Spring Cloud Vault**
Pulls secrets from HashiCorp Vault into the Spring `Environment`, so database passwords never sit in Git. Chapter 6.

**Spring Cloud Circuit Breaker**
One API, `CircuitBreakerFactory`, with pluggable implementations. Resilience4j is the main one (upgraded to 2.3 in 2025.1 and 2.4 in 2026.0). 2025.1 added an implementation on top of Spring Framework 7's built-in resilience support, and put the Spring Retry module into maintenance-only mode. Chapter 7.

**Spring Cloud Stream**
Binds plain `java.util.function` beans to Kafka or RabbitMQ topics through binders, so your code declares a `Consumer<OrderPlaced>` and configuration decides which topic feeds it. In 2026.0, Spring Cloud Bus, which broadcasts config refresh events, was folded into this project. Chapter 8.

**Spring Cloud Kubernetes**
Implements `DiscoveryClient` on top of Kubernetes Services and loads ConfigMaps and Secrets as property sources. On Kubernetes it often replaces both Eureka and Config Server. Chapter 11.

**Spring Cloud OpenFeign**
Declarative HTTP clients from annotated interfaces. Still released in every train (5.0 in 2025.1, 5.1 in 2026.0), but the Spring Cloud team describes it as feature-complete: it gets bug and security fixes, not new features. The team points new code toward Spring's own HTTP interface clients. Chapter 4 covers both so you can maintain existing Feign code.

**Spring Cloud Contract**
Consumer-driven contract tests that generate stubs for `WireMock`, letting the order team test against the payment API without running payment-service. Chapter 11.

## Putting the starters together

Here is what ShopFlow's `order-service` pulls in. Each starter maps to one row of the list above.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.cloud</groupId>
        <artifactId>spring-cloud-starter-netflix-eureka-client</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.cloud</groupId>
        <artifactId>spring-cloud-starter-config</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.cloud</groupId>
        <artifactId>spring-cloud-starter-circuitbreaker-resilience4j</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.cloud</groupId>
        <artifactId>spring-cloud-stream-binder-kafka</artifactId>
    </dependency>
</dependencies>
```

The Eureka client starter already brings in Spring Cloud LoadBalancer, so it does not need its own entry.

The matching configuration is short. The service names itself, imports its settings from Config Server, and points at Eureka:

```yaml
spring:
  application:
    name: order-service
  config:
    import: "optional:configserver:http://config-server:8888"
  cloud:
    stream:
      bindings:
        orderPlaced-out-0:
          destination: shopflow.orders.placed

eureka:
  client:
    service-url:
      defaultZone: http://eureka:8761/eureka/
```

The `optional:` prefix lets the service start in local development without Config Server running. Drop it in production so a missing config server fails fast instead of starting with defaults.

Now the code. A load-balanced `RestClient.Builder` resolves `http://inventory-service` through Eureka, and an HTTP interface sits on top of it:

```java
package com.example.orders.config;

import com.example.orders.inventory.InventoryClient;
import org.springframework.cloud.client.loadbalancer.LoadBalanced;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.support.RestClientAdapter;
import org.springframework.web.service.invoker.HttpServiceProxyFactory;

@Configuration
public class ClientConfig {

    @Bean
    @LoadBalanced
    RestClient.Builder loadBalancedRestClientBuilder() {
        return RestClient.builder();
    }

    @Bean
    InventoryClient inventoryClient(RestClient.Builder loadBalancedRestClientBuilder) {
        var restClient = loadBalancedRestClientBuilder
                .baseUrl("http://inventory-service")
                .build();
        return HttpServiceProxyFactory
                .builderFor(RestClientAdapter.create(restClient))
                .build()
                .createClient(InventoryClient.class);
    }
}
```

`inventory-service` here is not a DNS name. The load balancer intercepts the request, asks the discovery client for instances registered under that name, and rewrites the URL to a real host and port.

The circuit breaker wraps the payment call so that a struggling payment service fails fast instead of tying up order-service threads:

```java
package com.example.orders.payments;

import java.math.BigDecimal;
import java.util.UUID;
import org.springframework.cloud.client.circuitbreaker.CircuitBreakerFactory;
import org.springframework.stereotype.Service;

@Service
public class PaymentGateway {

    private final PaymentClient client;
    private final CircuitBreakerFactory<?, ?> breakers;

    public PaymentGateway(PaymentClient client, CircuitBreakerFactory<?, ?> breakers) {
        this.client = client;
        this.breakers = breakers;
    }

    public PaymentResult charge(UUID orderId, BigDecimal amount) {
        return breakers.create("payment").run(
                () -> client.charge(new ChargeRequest(orderId, amount)),
                failure -> PaymentResult.pendingRetry(orderId));
    }
}
```

`PaymentClient`, `ChargeRequest`, and `PaymentResult` are an HTTP interface and two records in the same package. The fallback returns a "pending" result so checkout can tell the customer their payment is being confirmed rather than showing a 500 page.

Publishing `OrderPlaced` with Spring Cloud Stream needs no Kafka API at all:

```java
package com.example.orders.events;

import java.util.UUID;
import org.springframework.cloud.stream.function.StreamBridge;
import org.springframework.stereotype.Component;

@Component
public class OrderEvents {

    public record OrderPlaced(UUID orderId, UUID customerId) {}

    private final StreamBridge bridge;

    public OrderEvents(StreamBridge bridge) {
        this.bridge = bridge;
    }

    public void orderPlaced(UUID orderId, UUID customerId) {
        bridge.send("orderPlaced-out-0", new OrderPlaced(orderId, customerId));
    }
}
```

The binding name `orderPlaced-out-0` matches the YAML above, which maps it to the `shopflow.orders.placed` topic. Swapping Kafka for RabbitMQ means changing the binder dependency, not this class.

When the service starts with Eureka running, its log shows the registration:

```text
INFO  c.n.d.DiscoveryClient    : DiscoveryClient_ORDER-SERVICE/10.0.3.17:order-service:8081 - registering service...
INFO  c.n.d.DiscoveryClient    : DiscoveryClient_ORDER-SERVICE/10.0.3.17:order-service:8081 - registration status: 204
```

> **Warning:** `@LoadBalanced` only applies to the builder bean you annotate. If you inject Boot's default auto-configured `RestClient.Builder` somewhere else and call `http://inventory-service`, the request goes to DNS and fails with `UnknownHostException`. Name the load-balanced bean clearly and inject it by name.

## What not to reach for

Plenty of tutorials still teach the 2016-era Netflix stack. Most of it is gone.

**Hystrix, Ribbon, Zuul 1**
Removed from Spring Cloud years ago. Use Spring Cloud Circuit Breaker with Resilience4j, Spring Cloud LoadBalancer, and Spring Cloud Gateway instead. If a guide imports `com.netflix.hystrix`, it is out of date.

**`RestTemplate` for new service calls**
Still present in Spring Framework, but Boot 4 code should use `RestClient` or HTTP interfaces. Eureka's own client no longer supports it as a transport.

**The old gateway artifact names**
`spring-cloud-starter-gateway` and `spring-cloud-starter-gateway-mvc` were replaced by the `server-webflux` and `server-webmvc` starters, and the old names were removed in 2025.1.

**Spring Retry-based circuit breaker**
In maintenance-only mode since 2025.1. Prefer Resilience4j, or the new Framework 7 resilience module for simple cases.

**Reactive Kafka binder**
The `spring-cloud-stream-binder-kafka-reactive` artifact was removed in 2025.1 because Reactor Kafka was discontinued. Use the regular Kafka binder.

**`bootstrap.yml`**
Config loading moved to `spring.config.import` several trains ago. Bootstrap context only returns if you add a legacy starter, and new projects should not.

> **Tip:** When you find a Spring Cloud example online, check two things before copying it: the Spring Boot version in its build file, and whether it uses `bootstrap.yml`, `RestTemplate`, or Netflix Ribbon. Any of those signals code written for an older train.

## When you do not need these tools

Spring Cloud solves problems that exist only once you run several services, and several of its projects overlap with what a platform already gives you.

On Kubernetes, Services and DNS already provide discovery and basic load balancing, ConfigMaps and Secrets provide configuration, and an ingress controller or service mesh can handle edge routing and retries. Many teams there use Spring Cloud Kubernetes or no discovery library at all, and keep only Gateway, Circuit Breaker, and Stream. Chapter 3 ends with a direct comparison of Eureka, Kubernetes DNS, and Consul.

A modular monolith needs none of it. Adding Eureka to a single application only adds a process to keep running.

> **Interview:** "How does `@LoadBalanced` work?" The short answer: it marks a `RestClient.Builder` or `WebClient.Builder` so Spring Cloud adds an interceptor. The interceptor treats the URL host as a service ID, asks the load balancer for that service ID to choose one instance from the list the `DiscoveryClient` supplies, and rewrites the request to that instance's host and port.

## Summary

Spring Cloud is a release train of Spring projects that each cover one distributed-system problem: Eureka for discovery, LoadBalancer for instance selection, Gateway for the edge, Config and Vault for settings and secrets, Circuit Breaker with Resilience4j for resilience, Stream for messaging, and Kubernetes integration for teams on that platform. This course uses the 2025.1 train on Boot 4.1. The 2026.0 train pairs with Boot 4.2, and you always pick the train that matches your Boot line.

Some names you will see in older material are gone or fading: Hystrix, Ribbon, and Zuul were removed, the Spring Retry circuit breaker is in maintenance mode, and OpenFeign still ships but is feature-complete, with HTTP interface clients preferred for new code. The next chapter starts on the hardest part of the whole subject, which no library solves for you: deciding where one ShopFlow service ends and the next begins.
