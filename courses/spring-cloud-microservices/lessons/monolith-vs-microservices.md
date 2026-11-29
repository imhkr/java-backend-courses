# Monolith vs Microservices

In 2019 ShopFlow's architects drew a whiteboard full of boxes: twelve services, a message broker, a gateway. The team had eight developers. Eighteen months later they had merged the twelve services back into four, because every feature touched five of them and every release needed a coordinated deploy.

In 2023 a different team at ShopFlow hit the opposite wall. Their single order application had grown to 400,000 lines. A full build took 25 minutes, the test suite took 40, and the on-call engineer could not tell which of six teams owned a failing scheduled job.

Both teams made a reasonable choice at the time and both paid for it later. The question was never "which architecture is better". It was "which costs can we afford right now, and what will make the next move cheap".

This lesson compares the two styles on concrete dimensions, introduces the modular monolith as the middle option, and shows how ShopFlow's order platform can move from one to the other without a rewrite.

## Defining the two ends

**A monolith is an application whose features are built, tested, and deployed together as a single unit, usually one process sharing one database.**

**A microservice system is an application split into separately deployed services that each own their data and talk over the network.**

"Monolith" is not an insult. Many large, profitable products run as monoliths with excellent uptime. The word only describes the deployment unit. The internal structure can be clean or a mess in either style.

Here is ShopFlow's checkout as a monolith next to the same flow as services:

```mermaid
flowchart TB
    subgraph Monolith["shopflow-app (one JVM, one DB)"]
        direction LR
        C1[CheckoutController] --> O1[OrderModule]
        O1 --> I1[InventoryModule]
        O1 --> P1[PaymentModule]
        O1 --> DB1[(shopflow DB)]
        I1 --> DB1
        P1 --> DB1
    end
    subgraph Services["Microservices"]
        direction LR
        G[gateway] --> O2[order-service]
        O2 -. HTTP .-> I2[inventory-service]
        O2 -. HTTP .-> P2[payment-service]
        O2 --> DB2[(orders)]
        I2 --> DB3[(inventory)]
        P2 --> DB4[(payments)]
    end
```

In the top half every arrow is a method call inside one transaction against one database, while in the bottom half the dashed arrows are network calls and each database belongs to exactly one service.

## The same feature, two ways

Placing an order in the monolith is a single transactional method. Stock reservation, order creation, and payment either all commit or all roll back.

```java
package com.example.shopflow.checkout;

import com.example.shopflow.inventory.InventoryModule;
import com.example.shopflow.orders.Order;
import com.example.shopflow.orders.OrderRepository;
import com.example.shopflow.payments.PaymentModule;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CheckoutService {

    private final InventoryModule inventory;
    private final PaymentModule payments;
    private final OrderRepository orders;

    public CheckoutService(InventoryModule inventory, PaymentModule payments,
                           OrderRepository orders) {
        this.inventory = inventory;
        this.payments = payments;
        this.orders = orders;
    }

    @Transactional
    public Order checkout(CheckoutCommand command) {
        inventory.reserve(command.lines());          // UPDATE stock_levels
        var order = orders.save(Order.pending(command));
        payments.charge(order.id(), order.total());  // INSERT payments
        return orders.save(order.markPaid());
    }
}
```

If `payments.charge` throws, the database rolls back the stock reservation for free. That guarantee is the monolith's biggest gift, and it is easy to undervalue until you lose it.

In the microservice version, `order-service` cannot wrap a transaction around two other services. It reserves stock with one call, charges with another, and must undo the reservation itself if the charge fails:

```java
package com.example.orders;

import com.example.orders.inventory.InventoryClient;
import com.example.orders.payments.PaymentClient;
import com.example.orders.payments.PaymentDeclinedException;
import org.springframework.stereotype.Service;

@Service
public class CheckoutService {

    private final InventoryClient inventory;
    private final PaymentClient payments;
    private final OrderRepository orders;

    public CheckoutService(InventoryClient inventory, PaymentClient payments,
                           OrderRepository orders) {
        this.inventory = inventory;
        this.payments = payments;
        this.orders = orders;
    }

    public Order checkout(CheckoutCommand command) {
        var reservation = inventory.reserve(command.lines());
        var order = orders.save(Order.pending(command, reservation.id()));
        try {
            payments.charge(order.id(), order.total());
        } catch (PaymentDeclinedException e) {
            inventory.release(reservation.id());     // compensating action
            return orders.save(order.markRejected());
        }
        return orders.save(order.markPaid());
    }
}
```

This version still has holes. What if `inventory.release` also fails? What if the charge timed out and actually succeeded on the payment side? Each of those needs an answer, and the answers (sagas, idempotency keys, an outbox) fill most of chapter 8. The extra code is the real cost of the split, measured in lines you have to write and test.

> **Warning:** A timeout is not a failure. When `payments.charge` times out, the payment service may have charged the card and simply been slow to reply. Treating the timeout as a decline and releasing the stock can ship goods nobody paid for, or charge a customer for an order you then cancel. Make remote operations idempotent and query their outcome before compensating.

## Comparing them dimension by dimension

**Development speed early on**
The monolith wins clearly. One repository, one build, one IDE run configuration, refactoring across modules with a single rename. A new feature is a new package, not a new pipeline.

**Development speed at scale**
With many teams, microservices can win. Each team builds and tests only its service, so a pipeline runs in minutes instead of an hour. This only holds if boundaries are good. Bad boundaries make every feature a cross-team negotiation.

**Deployment**
A monolith deploys everything at once, so a risky change in one module delays all of them. Services deploy independently, which allows small, frequent releases but requires backward-compatible APIs between versions.

**Scaling**
A monolith scales by running more identical copies. That is often fine; a few large instances behind a load balancer handle a lot of traffic. Services let you run twelve catalog instances and two payment instances, which saves money only when load is very uneven across features.

**Reliability**
A monolith has fewer moving parts, so fewer things fail, but one bad module can crash the whole process. Services isolate failures between processes, yet add network failure modes. Without timeouts and circuit breakers, a slow payment service can still exhaust the order service's threads and take checkout down.

**Data and consistency**
The monolith gets ACID transactions and SQL joins across all data. Services get data ownership and freedom to choose storage per service, and give up cross-service transactions in exchange for eventual consistency.

**Operations**
One application to monitor versus many. Microservices need service discovery, centralized config, log aggregation, tracing, and usually a container platform. That is a platform team's worth of work.

**Technology choice**
Services can use different libraries, Java versions, or even languages. In practice most organizations standardize anyway, because every new stack needs its own expertise on call.

A rough summary for ShopFlow:

| Concern | Monolith | Microservices |
|---|---|---|
| Local transaction across orders, stock, payment | Yes | No, use sagas |
| Time to first feature | Days | Weeks (platform setup) |
| Independent team releases | Hard | Natural |
| Scale catalog without scaling payments | No | Yes |
| Components to operate | 1 app + 1 DB | 8+ apps, DBs, broker, gateway, discovery |
| Cross-feature debugging | Stack trace | Distributed tracing |

## The modular monolith

Most of the benefit people want from microservices comes from clear boundaries, and boundaries do not require a network. **A modular monolith is a single deployable whose code is split into modules with explicit public APIs and private internals, where modules never reach into each other's tables or classes.**

In Java you can enforce this with packages and visibility, with Maven modules, or with Spring Modulith, which verifies module dependencies in a test:

```java
package com.example.shopflow;

import org.junit.jupiter.api.Test;
import org.springframework.modulith.core.ApplicationModules;

class ModuleStructureTest {

    @Test
    void modulesRespectBoundaries() {
        ApplicationModules.of(ShopflowApplication.class).verify();
    }
}
```

Spring Modulith treats each direct sub-package of the main application package (`orders`, `inventory`, `payments`) as a module. If `orders` imports a class from `payments.internal`, `verify()` throws a `Violations` exception and the test fails. The report names the offending module, the non-exposed type, and the module that owns it. The exact wording varies between Spring Modulith versions, so treat this as an illustration of its shape, not verbatim output:

```text
Violations:
- Module 'orders' depends on non-exposed type
  com.example.shopflow.payments.internal.PaymentEntity within module 'payments'
```

Modules can also talk through application events instead of direct calls, which is close to how the services will later talk through a broker:

```java
package com.example.shopflow.orders;

import java.util.UUID;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderPlacement {

    public record OrderPlaced(UUID orderId, UUID customerId) {}

    private final OrderRepository orders;
    private final ApplicationEventPublisher events;

    public OrderPlacement(OrderRepository orders, ApplicationEventPublisher events) {
        this.orders = orders;
        this.events = events;
    }

    @Transactional
    public Order place(CheckoutCommand command) {
        var order = orders.save(Order.pending(command));
        events.publishEvent(new OrderPlaced(order.id(), command.customerId()));
        return order;
    }
}
```

A notification module listens for `OrderPlaced` without the orders module knowing it exists. When you later extract notifications into its own service, you change the transport from an in-process event to a broker message, and the business code barely moves.

> **Tip:** Treat the modular monolith as the default starting point for a new product. Extract a module into a service only when you can name the specific pain it fixes, such as a team blocked on releases or a component with very different scaling needs.

## Migrating: the strangler fig approach

ShopFlow did not rewrite its monolith. Big-bang rewrites tend to run late, chase a moving target, and ship with fewer features than the system they replace. Instead it used the strangler fig pattern: put a routing layer in front of the monolith and move one capability at a time behind it.

```mermaid
flowchart LR
    U[Clients] --> GW[API Gateway]
    GW -- "/api/catalog/**" --> CAT[catalog-service]
    GW -- "everything else" --> MONO[shopflow-app monolith]
    MONO -. "reads catalog via API" .-> CAT
```

The gateway sends catalog traffic to the new service and everything else to the monolith, and the monolith itself switches from reading catalog tables to calling the catalog API.

The steps for each extraction:

1. Make the module clean inside the monolith first: a public API, no foreign table access.
2. Build the new service with its own database and copy the data across.
3. Route a slice of traffic to it through the gateway and compare results.
4. Switch the monolith's internal callers to the service's API.
5. Delete the old module and its tables from the monolith.

Here is the gateway route from step 3, using Spring Cloud Gateway Server Web MVC (covered properly in chapter 5):

```yaml
spring:
  cloud:
    gateway:
      server:
        webmvc:
          routes:
            - id: catalog
              uri: http://catalog-service:8082
              predicates:
                - Path=/api/catalog/**
            - id: legacy
              uri: http://shopflow-app:8080
              predicates:
                - Path=/**
```

Routes are matched in order, so the specific catalog route must come before the catch-all route to the monolith.

Good first candidates are capabilities with few inbound dependencies and clear data ownership. At ShopFlow, notifications and catalog went first. Checkout went last, because it touches everything.

## Choosing for your situation

Some signals that a monolith, ideally modular, is the right call:

- One or two teams, or fewer than roughly 15 to 20 engineers on the product.
- The domain is still being discovered and boundaries change every few months.
- No platform for automated deployment, centralized logging, and tracing yet.
- Strong consistency across most operations is a hard business requirement.

Signals that extracting services will pay off:

- Several teams regularly block each other's releases.
- One capability needs very different scaling, availability, or security handling (payments in a PCI-scoped environment is a classic case).
- Module boundaries have been stable for a long time and are already enforced.
- You have, or can fund, the platform and on-call practices the services need.

> **Interview:** If asked "Would you start a new project with microservices?", a balanced answer is: usually not. Start with a modular monolith, enforce boundaries, and extract services when team or scaling pressure gives a concrete reason. Then mention the strangler fig pattern for how you would extract.

## Summary

A monolith deploys everything as one unit and gives you simple development, local transactions, and easy debugging, at the cost of release, scaling, and failure coupling as the organization grows. Microservices trade those couplings away for network failure, eventual consistency, and much heavier operations, and the trade pays off mainly when many teams work on one product or when parts of it have very different runtime needs.

The modular monolith sits between them and is the safest default: it gives you enforced boundaries now and makes later extraction cheap. When ShopFlow does extract a service, it moves one capability at a time behind a gateway using the strangler fig approach, and the next lesson introduces the Spring Cloud projects that handle the routing, discovery, configuration, and resilience that such a split requires.
