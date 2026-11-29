# Monolith vs Microservices

ShopFlow starts as a small team building an online shop. At first, one application is easy to run: checkout, inventory, and payments live in the same codebase, and a developer can test a change without starting a fleet of services.

As the product grows, several teams begin changing the same code. A release for one feature includes unrelated changes, and a busy catalog cannot be scaled without also running more copies of checkout. The team considers splitting the application.

The first split brings new work. Checkout now calls inventory and payment over the network. A timeout leaves the team unsure whether a payment succeeded, and a failure in one service can delay another. The team has traded some kinds of coupling for others.

Neither architecture wins by definition. The right choice depends on the costs your team can handle and the problems you need to solve.

**A monolith is one deployable application, while a microservice system is a set of independently deployable services that communicate across process boundaries.**

## Why the choice becomes visible

In a monolith, modules can call each other directly in one process. They may share a database, although that does not mean they should share every table without rules. In a microservice system, services run as separate processes and communicate over a network. A service should own its data and expose a contract rather than letting other services read its tables directly.

```mermaid
flowchart LR
    Client["Checkout request"] --> Mono["ShopFlow application"]
    Mono --> Orders["Orders module"]
    Mono --> Inventory["Inventory module"]
    Mono --> Payments["Payments module"]
    Orders --> SharedDB["ShopFlow database"]
    Inventory --> SharedDB
    Payments --> SharedDB
    ServiceClient["Checkout request"] --> OrderService["Order service"]
    OrderService -->|"HTTP request"| InventoryService["Inventory service"]
    OrderService -->|"HTTP request"| PaymentService["Payment service"]
    OrderService --> OrdersDB["Orders data"]
    InventoryService --> InventoryDB["Inventory data"]
    PaymentService --> PaymentsDB["Payments data"]
```

The monolith path uses in-process calls and can share a local database transaction; the service path adds network calls and separate data ownership.

A monolith is not necessarily one large, tangled codebase. It can have well-defined modules, stable interfaces, and tests that enforce boundaries. Conversely, splitting code into services does not automatically create good boundaries: if every feature requires coordinated changes across several services, the system may be harder to change than the original application.

A monolith can also run several copies behind a load balancer. The limitation is that those copies usually contain the same application, so scaling one capability means scaling the whole deployable. Microservices can scale capabilities independently, but that helps only when their runtime needs differ enough to justify the extra cost.

## What changes when a feature crosses a process boundary

A monolith can make a local database transaction cover multiple modules, if they use the same transaction manager and transactional database resource. Here, payment means recording a payment attempt in that database; a call to an external card provider would not become reversible just because it was made from the monolith.

```java
package com.example.monolith;

import java.math.BigDecimal;
import java.util.List;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
class MonolithicCheckout {

    private final InventoryModule inventory;
    private final PaymentModule payments;
    private final OrderRepository orders;

    MonolithicCheckout(InventoryModule inventory, PaymentModule payments,
                       OrderRepository orders) {
        this.inventory = inventory;
        this.payments = payments;
        this.orders = orders;
    }

    @Transactional
    Order checkout(CheckoutCommand command) {
        inventory.reserve(command.lines());
        Order order = orders.save(Order.pending(command));
        payments.recordCharge(order.id(), order.total());
        return orders.save(order.markPaid());
    }

    interface InventoryModule {
        void reserve(List<Line> lines);
    }

    interface PaymentModule {
        void recordCharge(UUID orderId, BigDecimal amount);
    }

    interface OrderRepository {
        Order save(Order order);
    }

    record CheckoutCommand(UUID customerId, List<Line> lines) {}

    record Line(UUID sku, int quantity, BigDecimal unitPrice) {}

    record Order(UUID id, UUID customerId, BigDecimal total, Status status) {
        static Order pending(CheckoutCommand command) {
            BigDecimal total = command.lines().stream()
                    .map(line -> line.unitPrice()
                            .multiply(BigDecimal.valueOf(line.quantity())))
                    .reduce(BigDecimal.ZERO, BigDecimal::add);
            return new Order(UUID.randomUUID(), command.customerId(),
                    total, Status.PENDING);
        }

        Order markPaid() {
            return new Order(id, customerId, total, Status.PAID);
        }
    }

    enum Status {
        PENDING, PAID
    }
}
```

That example’s rollback guarantee applies only to work performed through the shared transactional resource. It cannot undo an email, a message already consumed elsewhere, or a successful charge made by an external payment provider.

In a microservice system, checkout cannot use its local database transaction to roll back inventory’s database or payment’s database. The interfaces below represent remote-service clients; their HTTP implementations are intentionally outside this example.

```java
package com.example.microservices;

import java.math.BigDecimal;
import java.util.List;
import java.util.UUID;
import org.springframework.stereotype.Service;

@Service
class DistributedCheckout {

    private final InventoryClient inventory;
    private final PaymentClient payments;
    private final OrderRepository orders;

    DistributedCheckout(InventoryClient inventory, PaymentClient payments,
                        OrderRepository orders) {
        this.inventory = inventory;
        this.payments = payments;
        this.orders = orders;
    }

    CheckoutResult checkout(CheckoutCommand command) {
        Reservation reservation = inventory.reserve(command.lines());
        Order order = orders.save(Order.pending(reservation.id()));

        try {
            payments.charge(order.id(), order.total());
        } catch (PaymentDeclinedException exception) {
            inventory.release(reservation.id());
            orders.save(order.withStatus(Status.REJECTED));
            return new CheckoutResult(order.id(), Status.REJECTED);
        }

        orders.save(order.withStatus(Status.PAID));
        return new CheckoutResult(order.id(), Status.PAID);
    }

    interface InventoryClient {
        Reservation reserve(List<Line> lines);
        void release(UUID reservationId);
    }

    interface PaymentClient {
        void charge(UUID orderId, BigDecimal amount);
    }

    interface OrderRepository {
        Order save(Order order);
    }

    record CheckoutCommand(List<Line> lines) {}

    record Line(UUID sku, int quantity) {}

    record Reservation(UUID id) {}

    record Order(UUID id, BigDecimal total, Status status) {
        static Order pending(UUID reservationId) {
            return new Order(reservationId, BigDecimal.ZERO, Status.PENDING);
        }

        Order withStatus(Status newStatus) {
            return new Order(id, total, newStatus);
        }
    }

    record CheckoutResult(UUID orderId, Status status) {}

    enum Status {
        PENDING, PAID, REJECTED
    }

    static class PaymentDeclinedException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        PaymentDeclinedException(String message) {
            super(message);
        }
    }
}
```

This is a teaching sketch, not production checkout logic: it omits persistence details, transport adapters, and recovery after a process crash. Even in this short flow, releasing stock can fail. More importantly, a payment timeout does not prove that the payment failed; the payment service may have completed the charge but lost or delayed its response.

```mermaid
sequenceDiagram
    participant Client
    participant Order as Order service
    participant Stock as Inventory service
    participant Pay as Payment service
    Client->>Order: Submit checkout
    Order->>Stock: Reserve items
    Stock-->>Order: Reservation id
    Order->>Pay: Charge order
    Pay-->>Order: Declined
    Order->>Stock: Release reservation
    Order-->>Client: Order rejected
```

The sequence shows the compensating release required after a confirmed decline; an uncertain timeout needs outcome checking rather than being treated as a decline.

## The middle path: a modular monolith

A modular monolith is one deployable application with modules that have explicit boundaries. It keeps in-process calls and can use local transactions, while making it clear which module owns a capability and which types other modules may use.

For ShopFlow, `orders`, `inventory`, and `payments` could be separate modules in one application. The orders module would call a published inventory interface, not reach into inventory’s internal classes or tables. Package visibility, build-module boundaries, architecture tests, or a combination can help enforce that rule.

This approach is useful when the domain is still changing or the team has not yet built the operational platform for distributed services. Good module boundaries also make a later extraction easier: the team can replace an in-process interface with a network adapter without first untangling every feature.

A modular monolith does not guarantee easy extraction. Modules may still share data or rely on behavior that cannot cross a service boundary unchanged. Treat the boundary as a design constraint and review it as the application evolves.

## Moving one capability at a time

When there is a concrete reason to split, extract a capability gradually rather than replacing the whole application in one release. For example, ShopFlow might move catalog reads first, leaving checkout and the rest of the application in the monolith while the new service takes ownership of catalog data.

```mermaid
flowchart LR
    Users["ShopFlow clients"] --> Gateway["Routing layer"]
    Gateway -->|"Catalog paths"| Catalog["Catalog service"]
    Gateway -->|"Other paths"| Monolith["ShopFlow monolith"]
    Monolith -->|"Catalog contract"| Catalog
```

The routing layer sends catalog traffic to the new service while other requests remain on the monolith; the monolith must also stop depending directly on catalog-owned tables.

A practical extraction usually starts by enforcing the module boundary in the monolith. The team then gives the new service ownership of its data, moves or synchronizes the required records, and changes callers to use the service contract. Traffic can be shifted in stages, with checks for correctness and a way to recover if the new path has problems. The old module and data access should be removed only after the new owner is working as intended.

This is one reason to begin with a modular monolith: it gives the team a smaller, testable boundary before adding network failure, service deployment, discovery, and observability. Those Spring Cloud topics are covered in later lessons.

## What Monolith vs Microservices Is NOT

### A ranking from outdated to modern

A monolith is not automatically a legacy mistake, and microservices are not automatically an upgrade. Choose based on concrete needs, not fashion.

### A guarantee of independent teams

Separate deployments can help teams release independently, but only when service boundaries and contracts support that independence. Shared ownership, incompatible changes, or frequent cross-service work can keep teams coupled.

### A guarantee of isolation or consistency

A service boundary does not make failures disappear. Services can still depend on one another at runtime, and their data changes do not share one ordinary local database transaction. Isolation and consistency require deliberate design.

## Putting It All Together

A monolith offers a simple deployment and can make local development, debugging, and transactions straightforward. Its modules still need boundaries, and scaling the whole application may be wasteful when only one capability needs more capacity.

Microservices can support independent deployment and scaling, but they add network failures, more operational work, and coordination around data and contracts. Those costs can be worthwhile when stable boundaries address real team or runtime needs; they are not benefits that appear merely by splitting a codebase.

For a new ShopFlow product, a modular monolith is a sensible starting point when the team is still learning the domain. Keep module ownership explicit, then extract a capability only when there is a specific reason and a plan for its data, communication, and failure behavior.
