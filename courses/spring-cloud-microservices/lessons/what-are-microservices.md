# What are Microservices?

Picture a small online shop called ShopFlow. It started as one Spring Boot application with a catalog page, a cart, a checkout form, and a nightly job that emailed shipping updates. Four developers shipped it in three months, and it worked.

Three years later ShopFlow has forty developers in six teams. The checkout team wants to deploy twice a day. The catalog team is halfway through a risky search rewrite. Every release now needs a two-hour regression run because a change to the discount code once broke invoice generation, and nobody had noticed the two shared a utility class.

On Black Friday the product listing pages take ten times the normal traffic. The only way to scale them is to run more copies of the whole application, including the payment code, the admin screens, and the reporting job that nobody needs at 9 a.m. on a sale day.

None of this means the original design was wrong. It means the organization outgrew it. Microservices are one answer to that kind of growth, and this course uses ShopFlow's order platform as the running example for every pattern that follows.

## The problem microservices try to solve

Software size is rarely the real problem. Coordination is. When forty people commit to one codebase that ships as one artifact, every change waits on everyone else's changes, and every outage can come from anyone's code.

The symptoms are familiar:

**Release coupling**
One team's half-finished feature blocks another team's urgent fix, because both live in the same deployable. Feature flags help, but they add their own complexity.

**Scaling coupling**
You scale the whole process even when only one part is under load. Memory and CPU get sized for the sum of every feature.

**Failure coupling**
A memory leak in the PDF invoice generator takes down checkout, because they share a JVM heap.

**Technology coupling**
Upgrading a library or the Java version is a single, all-or-nothing project across the whole codebase.

Microservices attack these couplings by drawing hard boundaries. The trade is that you swap in-process method calls for network calls, and the network brings a new set of problems.

## The core idea

**A microservice architecture builds one application as a set of small services, each owning one business capability and its data, each deployed independently, and each talking to the others only through well-defined network APIs.**

Every word in that sentence carries weight. "Owning its data" means no other service reads its tables. "Deployed independently" means you can release the order service on Tuesday without touching the catalog service. "Well-defined APIs" means the contract is HTTP, gRPC, or messages on a broker, never a shared Java class with database access.

"Small" is the least important word. A service is the right size when one team can understand it fully and change it without asking another team for permission. Some services end up with fifty classes, some with five hundred.

> **Note:** The term became popular around 2014, but the ideas are older. Service-oriented architecture (SOA) in the 2000s had the same goal. The main differences are that microservices avoid a central enterprise service bus with business logic in it, and they rely on cheap automated deployment that did not exist back then.

## ShopFlow as microservices

Here is the order platform we will build across this course. Each box is a separate Spring Boot application with its own database or none at all.

```mermaid
flowchart LR
    Client[Web / Mobile client] --> GW[API Gateway]
    GW --> CAT[catalog-service]
    GW --> ORD[order-service]
    GW --> CUS[customer-service]
    ORD -->|HTTP: check stock| INV[inventory-service]
    ORD -->|HTTP: authorize| PAY[payment-service]
    ORD -- OrderPlaced event --> BUS[(Message broker)]
    BUS --> NOT[notification-service]
    BUS --> SHP[shipping-service]
    CAT --- CATDB[(catalog DB)]
    ORD --- ORDDB[(orders DB)]
    INV --- INVDB[(inventory DB)]
    PAY --- PAYDB[(payments DB)]
```

The gateway is the only public entry point, `order-service` calls inventory and payment synchronously during checkout, and it announces finished orders as events so that notification and shipping react without the order service knowing they exist.

Look at what the diagram implies. When a customer places an order, the order service cannot simply join the `orders` table to the `stock_levels` table. That data lives in another service's database. It has to ask, over the network, and handle the case where the answer never comes.

## How a service actually looks

A single microservice is an ordinary Spring Boot application. There is nothing special in the code that makes it "micro". What changes is what it is allowed to touch.

Here is a trimmed `order-service`. It owns orders and nothing else. To check stock, it calls `inventory-service` through a declared HTTP interface rather than reading inventory tables.

Each public record lives in its own file in `com.example.orders`:

```java
// OrderLine.java
package com.example.orders;

import java.math.BigDecimal;

public record OrderLine(String sku, int quantity, BigDecimal unitPrice) {}
```

```java
// PlaceOrderRequest.java
package com.example.orders;

import java.util.List;
import java.util.UUID;

public record PlaceOrderRequest(UUID customerId, List<OrderLine> lines) {}
```

```java
// Order.java
package com.example.orders;

import java.util.List;
import java.util.UUID;

public record Order(UUID id, UUID customerId, List<OrderLine> lines, String status) {}
```

```java
package com.example.orders.inventory;

import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.service.annotation.GetExchange;
import org.springframework.web.service.annotation.HttpExchange;

@HttpExchange("/api/stock")
public interface InventoryClient {

    record StockLevel(String sku, int available) {}

    @GetExchange("/{sku}")
    StockLevel stockFor(@PathVariable String sku);
}
```

```java
package com.example.orders;

import com.example.orders.inventory.InventoryClient;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderService {

    private final OrderRepository orders;
    private final InventoryClient inventory;

    public OrderService(OrderRepository orders, InventoryClient inventory) {
        this.orders = orders;
        this.inventory = inventory;
    }

    @Transactional
    public Order place(PlaceOrderRequest request) {
        for (var line : request.lines()) {
            var stock = inventory.stockFor(line.sku());   // network call
            if (stock.available() < line.quantity()) {
                throw new OutOfStockException(line.sku());
            }
        }
        var order = new Order(UUID.randomUUID(), request.customerId(),
                request.lines(), "PENDING_PAYMENT");
        return orders.save(order);
    }
}
```

`OrderRepository` (a small persistence interface with a `save(Order)` method) and `OutOfStockException` live in the same package. The interesting line is the call to `inventory.stockFor`. In a monolith it would be a method call that always returns in microseconds. Here it is an HTTP request that can take two seconds, return a 503, or hang until a timeout fires. Later chapters wire this interface up with service discovery, load balancing, and a circuit breaker.

Each service also has its own configuration and its own port in local development:

```yaml
# order-service/src/main/resources/application.yml
spring:
  application:
    name: order-service
  datasource:
    url: jdbc:postgresql://localhost:5433/orders
    username: orders
    password: ${ORDERS_DB_PASSWORD}
server:
  port: 8081
```

`spring.application.name` matters more than it looks. Discovery servers, config servers, tracing systems, and log aggregators all use it to identify the service, so pick a stable, lowercase name early.

> **Warning:** The quickest way to ruin a microservice architecture is to let two services share a database schema "just for now". The moment `shipping-service` reads the `orders` table directly, you can no longer change that table without coordinating two deployments, and you have rebuilt the monolith with extra network hops.

## The defining properties

Teams argue about definitions, but most working systems share these traits.

**Organized around business capabilities**
Services map to things the business talks about: orders, payments, inventory. They do not map to technical layers like "the database service" or "the validation service". A layered split forces every feature to touch every service.

**Independently deployable**
This is the test that matters most. If releasing `order-service` requires releasing `payment-service` at the same moment, you have a distributed monolith. Contracts must be versioned and backward compatible so each side can move alone.

**Decentralized data**
Each service owns its storage and exposes data only through its API or events. The payment service might use PostgreSQL while the catalog uses Elasticsearch for search. The cost is that cross-service queries and transactions need new patterns, covered in the event-driven chapter.

**Smart endpoints, simple pipes**
Business logic lives inside services. The network, the gateway, and the broker move bytes and apply cross-cutting rules such as authentication and rate limits. They do not decide whether an order is valid.

**Designed for failure**
Any remote call can fail, so every service must decide what to do when a dependency is slow or down. Timeouts, retries, circuit breakers, and fallbacks stop being optional.

**Automated everything**
With fifteen services, manual deployment and manual log-grepping do not scale. Continuous delivery, centralized logs, metrics, and distributed tracing are prerequisites, not extras.

## What you pay for it

Microservices move complexity. They do not remove it. The code inside each service gets simpler, while the system around the services gets harder.

**Network latency and failure**
A checkout that touches four services makes at least four network round trips. At 5 ms each that is fine. When one dependency degrades to 3 seconds, the whole checkout does too, unless you designed for it.

**Data consistency**
You lose the single ACID transaction across orders, stock, and payments. If payment succeeds and the order update fails, you need a compensating action. This is where sagas and the outbox pattern come in.

**Operational load**
Fifteen services means fifteen pipelines, fifteen sets of dashboards, fifteen things to patch for the next CVE, and a platform to run them on.

**Debugging across processes**
A stack trace stops at the process boundary. To follow one customer's failed checkout you need a trace ID that travels through every hop.

**Testing**
Unit tests stay easy. Proving that `order-service` version 14 still works with `payment-service` version 9 needs contract tests and good integration environments.

Here is what a single failed checkout can look like before you add tracing. Each line comes from a different service, and nothing ties them together:

```text
order-service     12:01:07.412 INFO  Placing order for customer 7f3c...
inventory-service 12:01:07.420 INFO  GET /api/stock/SKU-1001 -> 200
payment-service   12:01:07.431 WARN  Card processor slow, waited 2900ms
order-service     12:01:10.433 ERROR I/O error on POST /api/payments: Read timed out
```

With three customers checking out at the same second, you cannot tell which warning belongs to which error. Chapter 9 fixes this with trace propagation.

> **Interview:** A common question is "What is the biggest downside of microservices?" A strong answer names something concrete, for example losing local transactions and needing eventual consistency, and then explains how you would handle it, such as publishing events through an outbox table and making consumers idempotent.

## What microservices are not

**Not a goal in themselves**
Splitting a system is a tool for team autonomy and independent scaling. A three-person startup with one product rarely needs it.

**Not the same as containers or Kubernetes**
You can run a monolith in a container and microservices on plain VMs. Kubernetes makes many services easier to operate, but it does not define the architecture.

**Not "one service per entity"**
A `customer-address-service` and a `customer-email-service` that always change together are one service split badly. Boundaries follow business capabilities and change patterns, not database tables.

**Not a fix for messy code**
If the monolith has no clear module boundaries, splitting it produces services with unclear boundaries plus network calls. Clean up the modules first. The next lesson shows how a modular monolith can be a better first step.

> **Tip:** A useful sanity check for any proposed service: can you name the team that owns it, the data it owns, and one change you could ship in it without touching any other service? If any of the three answers is vague, the boundary probably needs more thought.

## Summary

Microservices split one application into independently deployable services, each owning a business capability and its data and communicating only over network APIs. The architecture exists to remove release, scaling, failure, and technology coupling between teams, which matters most once an organization has many teams working on one product.

The price is paid in distributed-systems problems: unreliable networks, eventual consistency, harder debugging, and heavier operations. ShopFlow's order platform, with its gateway, order, inventory, payment, and notification services, will give us a concrete place to face each of those problems, and the rest of this course covers the Spring Cloud tools that make them manageable.
