# The Spring Cloud Toolbox

ShopFlow began as one application. After the team split inventory and payments into separate services, a release could move either service to a different host without changing its business logic.

But the order service still needed to find inventory, choose among its instances, and handle a slow payment provider. A properties file with fixed hostnames could not keep up with deployments.

The team also had configuration and messaging to consider. Database credentials should not be copied into every repository, and an order event should reach its consumers without tying the order code to one broker’s API.

Spring Cloud offers projects for many of these recurring distributed-system problems. Spring Boot still supplies the application foundation; teams add only the Cloud components they need.

**Spring Cloud is a family of Spring projects that helps applications handle common distributed-system concerns such as service discovery, routing, configuration, and resilient communication.**

## The problems a distributed system adds

In one process, calling another part of the application is usually an ordinary method call. Across processes, the caller must contend with network addresses, timeouts, unavailable instances, and independently changing deployments.

For ShopFlow, the common concerns include:

- **Discovery and load balancing:** Find instances of `inventory-service` and choose one for each request.
- **Routing and security:** Give external clients a stable entry point, and apply appropriate controls at the edge.
- **Configuration and secrets:** Keep environment-specific settings and credentials out of application code.
- **Resilience and messaging:** Set sensible behavior for remote failures, and publish events through a broker when asynchronous communication fits.
- **Observability:** Connect logs, metrics, and traces well enough to investigate a request that crosses services.

Spring Cloud provides projects for several of these concerns. It does not replace Spring Boot, Spring Security, or an observability strategy; it complements them. Which components you use depends on your deployment platform and the needs of your system.

```mermaid
flowchart LR
 A["Find service instances"] --> B["Discovery"]
 C["Choose an instance"] --> D["Load balancing"]
 E["Route external requests"] --> F["Gateway"]
 G["Share application settings"] --> H["Config"]
 I["Publish events"] --> J["Spring Cloud Stream"]
 K["Measure and trace requests"] --> L["Spring Boot and Micrometer"]
```

This diagram connects common microservice concerns to Spring projects or related Spring Boot capabilities.

## The core idea: choose pieces, not a platform

Spring Cloud is not one runtime that you install in front of your services. It is a set of projects with distinct responsibilities, intended to work with Spring Boot. A service might use Eureka for discovery, Spring Cloud LoadBalancer to select an instance, and a `RestClient` to make the HTTP call.

Those roles are related but different. Discovery provides information about available instances. Load balancing chooses an instance for a request. The HTTP client performs the request. If an application uses Kubernetes Services and DNS for discovery, it may not need Eureka; if it has no calls to other services, it may not need client-side load balancing.

```mermaid
sequenceDiagram
 participant OS as order-service
 participant LB as LoadBalancer
 participant EU as Eureka
 participant INV as inventory-service
 OS->>LB: Request inventory-service
 LB->>EU: Get available instances
 EU-->>LB: Instance list
 LB->>INV: Send request to selected address
 INV-->>OS: Return response
```

Here, Eureka supplies the instance list, while the load balancer selects an address for the caller’s request.

Spring Cloud projects are published in **release trains**: coordinated versions intended to work with particular Spring Boot lines. Use the train that matches your Boot version rather than selecting individual Cloud project versions. This lesson’s baseline is Spring Boot 4.2.0 with Spring Cloud 2026.0.0. Import the Cloud BOM and let it manage Cloud dependency versions:

```xml
<parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>4.2.0</version>
    <relativePath/>
</parent>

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
```

Do not mix release trains casually: incompatible versions can cause failures that appear only at startup or when a particular integration is used. Check the compatibility information for the exact versions you deploy.

## A practical map of the toolbox

These projects are useful landmarks. You do not need every one in every service.

**Spring Cloud Netflix Eureka** is a registry: services register under application names, and clients can query for instances. Its server and client starters are `spring-cloud-starter-netflix-eureka-server` and `spring-cloud-starter-netflix-eureka-client`.

**Spring Cloud LoadBalancer** selects an instance for a client request. It is commonly used with a discovery client, but selection and discovery remain separate responsibilities.

**Spring Cloud Gateway** handles routing and filters at an HTTP edge. Choose a gateway option that matches the application stack you intend to run; do not assume every gateway deployment uses the same runtime model.

**Spring Cloud Config and Spring Cloud Vault** address different needs. Config Server supplies application configuration from supported backends; Vault integration can supply secrets from HashiCorp Vault. Protect the server and its sources, and avoid treating ordinary configuration storage as a secret-management system.

**Spring Cloud Circuit Breaker** provides an abstraction for circuit-breaker implementations. Resilience4j is a common choice. Retries and circuit breakers solve different problems: a retry makes another attempt, while a circuit breaker can stop calls to a failing dependency. Spring Framework 7 also provides resilient-method support through `org.springframework.resilience.annotation.Retryable` and `@EnableResilientMethods`.

**Spring Cloud Stream** connects application functions and message channels to messaging systems through binders. It can reduce broker-specific code, but does not remove the need to design event contracts, delivery behavior, and consumer idempotency.

**Spring Cloud Kubernetes** integrates with Kubernetes features such as Services and configuration sources. If the platform already supplies discovery and routing, decide deliberately whether an additional registry or gateway is useful.

```mermaid
flowchart TB
 A["External client"] --> B["Gateway"]
 B --> C["order-service"]
 C --> D["Discovery and load balancing"]
 D --> E["inventory-service"]
 C --> F["Circuit breaker around payment call"]
 C --> G["Spring Cloud Stream"]
 G --> H["Message broker"]
 H --> I["notification-service"]
```

The diagram shows one possible composition: a gateway handles external traffic, the order service calls another service, and events travel through a broker.

## What Spring Cloud Is NOT

### A replacement for application design

A registry cannot choose good service boundaries, and a gateway cannot make an API contract stable by itself. The team still owns those design decisions. A tool can help implement a pattern; it cannot decide whether that pattern fits the business problem.

### A requirement for every Spring Boot application

A modular monolith does not need Eureka just because it uses Spring Boot. On Kubernetes, platform DNS and Services may already meet a team’s discovery needs. Compare what the platform provides with what the application needs before adding another component to operate.

### A guarantee that remote calls will succeed

Discovery can return an address for an instance that becomes unhealthy immediately afterward. A circuit breaker cannot determine the business meaning of a failed payment, and a fallback must not pretend that an uncertain outcome is success. Use timeouts, carefully selected retries, clear failure semantics, and monitoring appropriate to each dependency.

## Putting It All Together

A small order service might use Spring MVC for its API, Eureka for discovery, a load-balanced `RestClient` for an inventory call, and a payment client protected by a circuit breaker. Spring Cloud Stream can publish an event after the application records the order. Add only the dependencies required by the features you use:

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

The corresponding configuration gives the service a name, identifies its Config Server, names the event destination, and sets Eureka’s service URL. Eureka’s YAML property is camel-case `defaultZone`.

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

The `optional:` prefix is useful for a local setup where Config Server may not be running. In production, decide explicitly whether the application should fail to start when required remote configuration is unavailable; do not make that choice accidentally.

The following HTTP interface and configuration create a load-balanced inventory client. The service ID in the base URL is resolved through Spring Cloud’s client-side load-balancing integration when the request is made.

```java
package com.example.orders.inventory;

import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.service.annotation.GetExchange;
import org.springframework.web.service.annotation.HttpExchange;

@HttpExchange
public interface InventoryClient {

    @GetExchange("/stock/{sku}")
    StockResponse stock(@PathVariable String sku);

    record StockResponse(String sku, int available) {}
}
```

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
    InventoryClient inventoryClient(
            @LoadBalanced RestClient.Builder builder) {
        RestClient client = builder
                .baseUrl("http://inventory-service")
                .build();

        return HttpServiceProxyFactory
                .builderFor(RestClientAdapter.create(client))
                .build()
                .createClient(InventoryClient.class);
    }
}
```

A load-balanced builder is not the same as every `RestClient.Builder` in the application. Inject the qualified builder where you need service-ID resolution; a plain HTTP client will treat `inventory-service` as a hostname to resolve through ordinary networking.

For payments, make the uncertain outcome explicit. The fallback below does not claim that a charge succeeded or failed; the caller can return an appropriate response and reconcile the payment separately.

```java
package com.example.orders.payments;

import java.math.BigDecimal;
import java.util.UUID;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.service.annotation.HttpExchange;
import org.springframework.web.service.annotation.PostExchange;

@HttpExchange
public interface PaymentClient {

    @PostExchange("/payments")
    PaymentResult charge(@RequestBody ChargeRequest request);

    record ChargeRequest(UUID orderId, BigDecimal amount) {}

    record PaymentResult(UUID orderId, String status) {
        public static PaymentResult unknown(UUID orderId) {
            return new PaymentResult(orderId, "UNKNOWN");
        }
    }
}
```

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

    public PaymentGateway(
            PaymentClient client,
            CircuitBreakerFactory<?, ?> breakers) {
        this.client = client;
        this.breakers = breakers;
    }

    public PaymentClient.PaymentResult charge(UUID orderId, BigDecimal amount) {
        PaymentClient.ChargeRequest request =
                new PaymentClient.ChargeRequest(orderId, amount);

        return breakers.create("payment").run(
                () -> client.charge(request),
                failure -> PaymentClient.PaymentResult.unknown(orderId));
    }
}
```

Treat this as a starting map, not a checklist. Confirm that each component fits your platform, choose compatible versions, and define failure behavior in business terms. The next step is deciding where the service boundaries belong; Spring Cloud can support those boundaries, but it cannot choose them for you.
