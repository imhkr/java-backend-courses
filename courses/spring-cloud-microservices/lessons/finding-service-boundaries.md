# Finding Service Boundaries

A small online shop split its monolith by database table. It created Customer, Address, Product, and Order services, then found that checkout needed several of them to answer one question. When Address slowed down, checkout slowed down too.

The team had gained network calls without gaining independence. A change to how addresses were stored still required changes and coordinated deployments across multiple services.

They changed how they chose boundaries. Instead of asking which table deserved a service, they asked which business rules and data needed to change together. Ordering owned the order lifecycle; Inventory owned stock counts. The teams agreed on a small contract between them.

Start with a few coarse boundaries, then split only when a real need appears. That keeps the number of network calls and independently operated services manageable. **A service boundary encloses business rules and the data they own so that related changes and transactions usually stay within it.**

## The Problem: Services Cut Along Tables

A service for every table is a poor starting point. `CustomerService` and `AddressService` may expose simple CRUD operations, but they do not necessarily own a complete business capability. A request such as “show this customer’s recent orders and shipping addresses” may have to call several services just to assemble one result.

Every synchronous call adds latency and another possible failure. If a request needs five services in sequence, all five must respond for that request to finish. Splitting one application into many small services can therefore create a distributed monolith: services that depend on one another as tightly as parts of a monolith, but communicate over a network.

```mermaid
flowchart LR
    A["Client (browser)"] --> B["CustomerService"]
    B --> C["AddressService"]
    B --> D["OrderService"]
    D --> C
    D --> E["ProductService"]
```

The arrows show calls needed to answer a business request; this layout follows the tables more than the work the shop needs to do.

A better boundary starts from a business capability. Ordering manages the order lifecycle. Inventory manages stock. Billing manages invoices and payment-related rules. These are candidates, not a required list: a business’s actual vocabulary and change patterns should guide the design.

## The Core Idea: Bounded Contexts and Data Ownership

Domain-driven design calls a model with its own vocabulary and rules a bounded context. The same word can mean different things in different contexts. “Product,” for example, might mean a searchable catalog entry, a stock-keeping unit, or a priced invoice line.

| Context | Meaning of “Product” | Main concern |
|---|---|---|
| Catalog | A sellable item with a title and description | Search and presentation |
| Inventory | A stock-keeping unit | Counts and reservations |
| Billing | A priced line on an invoice | Price, tax, and currency |

```mermaid
classDiagram
    class CatalogProduct {
        +String sku
        +String title
        +String description
    }
    class InventoryItem {
        +String sku
        +int quantityOnHand
    }
    class BillingLine {
        +String sku
        +Money unitPrice
    }
```

The contexts can share a stable identifier such as an SKU without sharing one universal `Product` class or model.

Use three practical checks when you consider a boundary:

- **Data ownership:** One service owns its data. Other services use its contract rather than querying its tables directly.
- **Consistency:** Operations that must succeed or fail together in one ACID transaction usually belong inside the same service.
- **Change ownership:** A team should be able to change and deploy its service without routine coordination with another team.

The last check is related to Conway’s Law: an organization’s communication structure tends to influence the systems it builds. It is not a rule that each team must own exactly one service. The useful question is whether the proposed boundary gives clear responsibility rather than adding a permanent coordination point.

A boundary is also a deployment boundary, not just a package name. If Ordering imports Inventory’s JPA entities, reads its tables, or depends on its internal classes, the two services remain coupled even if their code sits in separate repositories.

## Building the Boundary: Ordering Calls Inventory

The example uses an Ordering-owned request and response contract, an HTTP client, and an application service. Ordering does not import Inventory’s entities. In a Spring Boot application, use `spring-boot-starter-restclient` for `RestClient`; the client below receives its base URL through configuration.

The request and response records describe only what Ordering needs. The response ignores unknown JSON properties, allowing Inventory to add fields without making this consumer reject the response.

```java
package com.example.order.client;

public record InventoryCheckRequest(String sku, int quantity) {
}
```

```java
package com.example.order.client;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

@JsonIgnoreProperties(ignoreUnknown = true)
public record InventoryCheckResponse(String sku, boolean available) {
}
```

The client keeps the HTTP details in one place. `retrieve()` turns HTTP error responses into exceptions by default; those failures are not silently treated as “out of stock.”

```java
package com.example.order.client;

import java.util.Objects;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class InventoryClient {

    private final RestClient restClient;

    public InventoryClient(
            RestClient.Builder builder,
            @Value("${inventory.base-url}") String baseUrl) {
        this.restClient = builder.baseUrl(baseUrl).build();
    }

    public InventoryCheckResponse check(InventoryCheckRequest request) {
        InventoryCheckResponse response = restClient.post()
                .uri("/api/inventory/availability")
                .body(request)
                .retrieve()
                .body(InventoryCheckResponse.class);

        return Objects.requireNonNull(response, "Inventory returned an empty response");
    }
}
```

Ordering’s domain model stays separate from the HTTP contract. The service asks about each line and rejects a line that Inventory reports unavailable. Persistence is omitted here so the example stays focused on the service boundary.

```java
package com.example.order.domain;

import java.util.List;
import java.util.UUID;

public record Order(UUID id, String customerId, List<Line> lines) {

    public Order {
        lines = List.copyOf(lines);
    }

    public record Line(String sku, int quantity) {
    }
}
```

```java
package com.example.order.domain;

public class OutOfStockException extends RuntimeException {

    public OutOfStockException(String sku) {
        super("Not enough stock for SKU " + sku);
    }
}
```

```java
package com.example.order.domain;

import com.example.order.client.InventoryCheckRequest;
import com.example.order.client.InventoryCheckResponse;
import com.example.order.client.InventoryClient;
import java.util.List;
import java.util.UUID;
import org.springframework.stereotype.Service;

@Service
public class OrderPlacementService {

    private final InventoryClient inventory;

    public OrderPlacementService(InventoryClient inventory) {
        this.inventory = inventory;
    }

    public Order place(String customerId, List<Order.Line> lines) {
        for (Order.Line line : lines) {
            InventoryCheckResponse response = inventory.check(
                    new InventoryCheckRequest(line.sku(), line.quantity()));

            if (!response.available()) {
                throw new OutOfStockException(line.sku());
            }
        }

        return new Order(UUID.randomUUID(), customerId, lines);
    }
}
```

The controller exposes an Ordering endpoint and maps its request to the domain model. Its public request type is separate from both the domain model and Inventory’s contract.

```java
package com.example.order.web;

import com.example.order.domain.Order;
import com.example.order.domain.OrderPlacementService;
import com.example.order.domain.OutOfStockException;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/orders")
public class OrderController {

    public record PlaceOrderRequest(String customerId, List<Item> items) {

        public record Item(String sku, int quantity) {
        }
    }

    private final OrderPlacementService placement;

    public OrderController(OrderPlacementService placement) {
        this.placement = placement;
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    public Order place(@RequestBody PlaceOrderRequest request) {
        List<Order.Line> lines = request.items().stream()
                .map(item -> new Order.Line(item.sku(), item.quantity()))
                .toList();

        return placement.place(request.customerId(), lines);
    }

    @ExceptionHandler(OutOfStockException.class)
    @ResponseStatus(HttpStatus.CONFLICT)
    public String outOfStock(OutOfStockException exception) {
        return exception.getMessage();
    }
}
```

```mermaid
sequenceDiagram
    participant Caller as Order caller
    participant Controller as OrderController
    participant Service as OrderPlacementService
    participant Client as InventoryClient
    participant Inventory as Inventory service
    Caller->>Controller: POST /api/orders
    Controller->>Service: place(customerId, lines)
    loop each line
        Service->>Client: check(sku, quantity)
        Client->>Inventory: POST /api/inventory/availability
        Inventory-->>Client: available true or false
        Client-->>Service: InventoryCheckResponse
    end
    Service-->>Controller: Order
    Controller-->>Caller: 201 Created
```

The sequence makes each boundary crossing visible: this version calls Inventory once per line, so a batch endpoint may be preferable for orders with many lines.

A focused unit test can replace the client with a Mockito mock; Inventory does not need to be running. The test checks Ordering’s decision, not the HTTP contract or Inventory’s behavior.

```java
package com.example.order.domain;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.example.order.client.InventoryCheckRequest;
import com.example.order.client.InventoryCheckResponse;
import com.example.order.client.InventoryClient;
import java.util.List;
import org.junit.jupiter.api.Test;

class OrderPlacementServiceTest {

    private final InventoryClient inventory = mock(InventoryClient.class);
    private final OrderPlacementService service = new OrderPlacementService(inventory);

    @Test
    void rejectsOrderWhenAnyLineIsUnavailable() {
        when(inventory.check(any(InventoryCheckRequest.class)))
                .thenReturn(new InventoryCheckResponse("SKU-1", false));

        assertThatThrownBy(() -> service.place(
                "cust-7", List.of(new Order.Line("SKU-1", 2))))
                .isInstanceOf(OutOfStockException.class);
    }

    @Test
    void returnsOrderWhenStockIsAvailable() {
        when(inventory.check(any(InventoryCheckRequest.class)))
                .thenReturn(new InventoryCheckResponse("SKU-1", true));

        Order order = service.place("cust-7", List.of(new Order.Line("SKU-1", 2)));

        assertThat(order.customerId()).isEqualTo("cust-7");
        assertThat(order.lines()).hasSize(1);
    }
}
```

Configure the address outside the Java code so each environment can point to its own Inventory service.

```yaml
inventory:
  base-url: http://localhost:8081
```

## Production Concerns and Pitfalls

The example demonstrates a boundary; it is not a complete order workflow. An availability check does not reserve stock. Another order could consume the stock after Inventory replies but before Ordering saves its order. A real design needs an inventory operation with appropriate reservation semantics and a plan for what happens if later steps fail.

Before splitting a workflow, ask whether it needs an all-or-nothing transaction across the proposed boundary. If it does, keeping the work together may be simpler. If the business requires separate services, it must accept a distributed workflow rather than assuming one database transaction can cover them.

Watch for these boundary mistakes:

- **Entity services:** A service per table tends to create chatty requests and unclear ownership.
- **Shared internal models:** Sharing JPA entities couples services to each other’s persistence decisions. Share a small, deliberate contract only when doing so helps; keep each service’s entities private.
- **Chatty synchronous calls:** Several sequential calls for one task may signal a poor boundary or a contract that should support a batch operation.
- **Unplanned failures:** A network call can time out or fail. The example sets no timeout and is not production-ready. Configure timeouts and decide how callers handle failures; do not treat every communication failure as a business answer.

The safest design is not always the one with the fewest services. It is the one whose ownership and failure behavior fit the business, without making every routine change cross multiple teams and deployments.

## What Service Boundaries Are NOT

### A code-size target

There is no right number of classes or lines per service. A larger service with clear ownership can be easier to change than several tiny services that must always deploy together.

### A folder layout

Packages such as `com.example.order` and `com.example.inventory` do not create independent services if they still run as one deployment and freely share data. A real service boundary includes an explicit contract and independent ownership of its internals.

### A reason to split early

Splitting adds network communication, deployment work, and operational responsibility. A modular monolith can keep business concepts separate while avoiding those costs. Extract a service when there is a concrete reason, not because a diagram looks more distributed.

## Putting It All Together

Start by naming the business capabilities and the rules each one owns. Identify which data each capability controls, then group operations that must succeed or fail together. Check whether each resulting group has a clear owner and can change without routine coordination. Finally, draw the calls between groups and count how many a common task needs.

In the example, Ordering owns the order lifecycle and Inventory owns stock data. Their explicit contract avoids importing Inventory’s internal model, but a simple availability check is not enough to guarantee stock for a real order. The boundary is a useful starting point; reservation semantics, timeouts, and failure handling must be designed before production.
