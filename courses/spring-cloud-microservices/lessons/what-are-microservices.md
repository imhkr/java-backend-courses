# What are Microservices?

ShopFlow began as one Spring Boot application. Its catalog, checkout, customer pages, and shipping email job shared a codebase and a release. That was a sensible way for a small team to build and run a product.

Years later, several teams worked on ShopFlow. A change to checkout could affect catalog code, and a release needed coordination across teams. Even when one part of the application was busy, scaling meant running more copies of the whole application.

The teams considered splitting the application. They wanted to release and scale parts independently, but they also needed to understand the cost: calls between processes can be slow or fail, and data that used to live in one database can no longer be changed in one transaction.

Microservices are one way to address those constraints, not a required next step for every growing application. In this course, ShopFlow’s order platform gives us a concrete example to use as we explore the design and Spring Cloud tooling in later lessons.

**Microservices are independently deployable services organized around business capabilities, each owning its data and communicating with other services through explicit contracts.**

## The problem: coordination

The hard part of a large application is often not the amount of code. It is the coordination required to change, release, and operate that code. When several teams share one deployable, a feature may wait for another team’s changes, even if the teams work in different parts of the product.

A shared application can also create operational coupling. If only catalog search needs more capacity, scaling the entire application may use more resources than necessary. If a component fails inside the shared process, it can affect unrelated work. These are reasons to consider separation, but they do not prove that a monolith is the wrong design.

A modular monolith can keep code organized into clear business areas while remaining one deployable application. It avoids network calls between modules and can use one database transaction when that fits the business. If the teams can work and release effectively this way, splitting the application may add cost without solving a real problem.

Microservices become useful when independent deployment, scaling, or ownership is worth the additional work. The decision should respond to specific constraints—not to the number of classes, a trend, or a desire to use more infrastructure.

## The core idea: business boundaries

A service should represent a business capability such as orders, inventory, or payments, rather than a technical layer such as “database access.” The service owns the rules and data for its capability. Other services use its published API or events; they do not reach into its implementation or tables.

Here is a simplified ShopFlow arrangement. A gateway is a common way to provide a public entry point, but it is not a requirement for every microservice system.

```mermaid
flowchart LR
    Client["Web or mobile client"] --> Gateway["API gateway"]
    Gateway --> Catalog["Catalog service"]
    Gateway --> Orders["Order service"]
    Gateway --> Customers["Customer service"]
    Orders -->|"HTTP stock request"| Inventory["Inventory service"]
    Orders -->|"HTTP payment request"| Payments["Payment service"]
    Catalog --- CatalogDB["Catalog data"]
    Orders --- OrdersDB["Order data"]
    Inventory --- InventoryDB["Inventory data"]
    Payments --- PaymentsDB["Payment data"]
```

The example gives each capability its own data boundary, while the order service uses network calls to ask inventory and payment services to do their work.

“Owns its data” is an important boundary. The order service should not query inventory tables directly, even if both services use the same database product. If another service reads those tables, a schema change can require coordinated releases and undermine independent ownership. A service may use a database internally, but its storage design is not automatically part of its public contract.

“Independently deployable” is another important test. A team should be able to release a compatible change to its service without requiring every other service to release at the same time. That requires stable contracts and care when changing them. A system split into processes that must all change together has distributed deployment without gaining much autonomy.

The word “small” is less useful than it sounds. Services vary in size. A better boundary is one that a team can understand and change with limited coordination, and that owns a coherent business capability. A service is not a win if its responsibilities are so narrow that ordinary changes require a chain of cross-service calls.

## What one service looks like

A microservice is still an application. Spring Boot does not make an application a microservice by itself; the boundary comes from what the application owns and how it interacts with other services. The following small example shows an order service asking an inventory service about stock through an HTTP interface.

Each public type below is in its own source file in the `com.example.orders` package.

```java
package com.example.orders;

import java.math.BigDecimal;

public record OrderLine(String sku, int quantity, BigDecimal unitPrice) {
}
```

```java
package com.example.orders;

import java.util.List;
import java.util.UUID;

public record PlaceOrderRequest(UUID customerId, List<OrderLine> lines) {
}
```

```java
package com.example.orders;

import java.util.List;
import java.util.UUID;

public record Order(UUID id, UUID customerId, List<OrderLine> lines, String status) {
}
```

This interface describes the stock lookup contract. Spring can create an HTTP client proxy for an interface annotated with `@HttpExchange`; the application must configure and register that proxy with a suitable `RestClient`.

```java
package com.example.orders;

import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.service.annotation.GetExchange;
import org.springframework.web.service.annotation.HttpExchange;

@HttpExchange("/api/stock")
public interface InventoryClient {

    record StockLevel(String sku, int available) {
    }

    @GetExchange("/{sku}")
    StockLevel stockFor(@PathVariable("sku") String sku);
}
```

The repository is a small application-owned port. An implementation is needed to persist orders; this interface alone does not create a database mapping or a Spring Data repository.

```java
package com.example.orders;

public interface OrderRepository {
    Order save(Order order);
}
```

The service depends on the repository and the inventory contract through constructor injection. The example omits application wiring and persistence details so the boundary is easy to see.

```java
package com.example.orders;

import java.util.UUID;
import org.springframework.stereotype.Service;

@Service
public class OrderService {

    private final OrderRepository orders;
    private final InventoryClient inventory;

    public OrderService(OrderRepository orders, InventoryClient inventory) {
        this.orders = orders;
        this.inventory = inventory;
    }

    public Order place(PlaceOrderRequest request) {
        for (OrderLine line : request.lines()) {
            InventoryClient.StockLevel stock = inventory.stockFor(line.sku());
            if (stock.available() < line.quantity()) {
                throw new OutOfStockException(line.sku());
            }
        }

        Order order = new Order(
                UUID.randomUUID(),
                request.customerId(),
                request.lines(),
                "PENDING_PAYMENT");
        return orders.save(order);
    }
}
```

```java
package com.example.orders;

public class OutOfStockException extends RuntimeException {

    public OutOfStockException(String sku) {
        super("Insufficient stock for SKU: " + sku);
    }
}
```

This class diagram separates the order service’s local persistence boundary from its remote inventory contract.

```mermaid
classDiagram
    class OrderService {
        -OrderRepository orders
        -InventoryClient inventory
        +place(PlaceOrderRequest) Order
    }
    class OrderRepository {
        +save(Order) Order
    }
    class InventoryClient {
        +stockFor(String) StockLevel
    }
    class PlaceOrderRequest
    class Order
    class OrderLine
    OrderService --> OrderRepository : saves
    OrderService --> InventoryClient : calls remotely
    OrderService ..> PlaceOrderRequest : accepts
    OrderService ..> Order : returns
    PlaceOrderRequest o-- OrderLine : contains
    Order o-- OrderLine : contains
```

The service talks to inventory through its declared contract and saves orders through its own persistence boundary.

The example is intentionally incomplete as a production checkout. A stock lookup does not reserve stock, so availability can change before an order is confirmed. Calling inventory once per line can also create many network requests. In a real application, the contract and workflow must address these cases. The code illustrates the boundary, not a complete ordering design.

A service’s configuration is separate from the Java boundary. For example, this `application.yml` gives the order application a stable name and a local development port:

```yaml
spring:
  application:
    name: order-service

server:
  port: 8081
```

The application name is commonly used by Spring Cloud components and operations tooling to identify a service. Separate processes can use separate configuration and ports in local development; the exact deployment arrangement depends on the environment.

## What the architecture costs

A method call inside one process is different from an HTTP call. A remote call can be delayed, rejected, or interrupted, and the caller must decide how to respond. One service’s availability now depends, at least for some operations, on the behavior of another service.

```mermaid
sequenceDiagram
    participant Client
    participant Gateway
    participant OrderService
    participant InventoryService
    participant PaymentService
    Client->>Gateway: Submit checkout
    Gateway->>OrderService: Forward request
    OrderService->>InventoryService: Check stock
    InventoryService-->>OrderService: Stock available
    OrderService->>PaymentService: Request authorization
    Note over PaymentService: The payment dependency is slow
    PaymentService--xOrderService: Response does not arrive in time
    OrderService-->>Gateway: Return checkout failure
    Gateway-->>Client: Show failure
```

The sequence shows how a slow dependency can affect checkout even when the order service itself is healthy.

That failure is only one part of the cost. Without a shared database transaction, a workflow involving orders, stock, and payment cannot be rolled back as one local operation. Teams need explicit approaches to consistency and recovery. Distributed tracing and centralized logs help follow work across processes, while automated delivery and monitoring help teams operate multiple services.

Microservices also do not eliminate coordination. Teams still need to agree on contracts, handle compatibility, and understand how a change affects callers. If a small feature needs several synchronous calls, it can become slower and more fragile than the equivalent in-process operation. Timeouts and other resilience techniques matter, but their details belong to later lessons.

Use microservices when their independence solves a real problem and the team can support the operational work. If a clear modular monolith meets the product’s needs, it can be the simpler and better choice.

## What Microservices Are NOT

### Not a goal by themselves

A service count is not a measure of progress. Splitting a system makes sense when independent ownership, releases, or scaling provide enough value to justify network and operational costs. A small team with one product may be better served by one well-structured application.

### Not containers or Kubernetes

Containers and Kubernetes are ways to package and run software. They do not decide whether the application’s business boundaries are sound. A monolith can run in containers, and services can run without Kubernetes.

### Not one service per database entity

A service for every table or entity creates boundaries based on storage details, not business capability. If two supposed services always change together or call each other for ordinary work, the split may be in the wrong place. Design boundaries around responsibility and change, not table names.

## Putting It All Together

Microservices separate an application into independently deployable services with business responsibilities, data ownership, and explicit communication contracts. The point is to let teams change and operate parts of a system with less coupling—not to make every application distributed.

The same separation introduces network failure, consistency challenges, deployment work, and harder debugging. Those costs are part of the architecture, not edge cases to handle after the split.

For ShopFlow, the order service can own orders and use inventory and payment contracts without sharing their internal data. The rest of this course develops the skills needed to design and operate such a system, from service discovery and communication to resilience, observability, and deployment.
