# Database per Service

A shop starts with one PostgreSQL database for customers, orders, invoices, and stock. At first, any team can join any tables, and changes seem quick because the whole system shares one schema.

Then the Customer team needs to change a column. Order code, reports, and a nightly job also use it. A migration may block conflicting operations while it runs, and the teams have to coordinate the change.

The team splits the application into Order and Customer services, but leaves both connected to the same tables. The service boxes are separate; the data boundary is not. A change to one team’s tables can still break another team’s deploy.

The team changes the rule: each service owns its data, and other services use the owner’s published interface rather than querying its tables directly. **Database per Service means each service owns its data store, and other services access that data only through the owner’s contract.**

## The Shared Database Problem

A shared database couples services through tables, columns, constraints, and database behavior. Those dependencies are often invisible in service APIs and code reviews. A team may not know which other services read a column until a schema change breaks them.

Common symptoms include:

- Deploys need coordination because a schema change can break another service.
- A long-running transaction can hold locks that a conflicting operation needs.
- Foreign keys between domains constrain changes on both sides.
- Teams hesitate to remove a column because its readers are unknown.

```mermaid
flowchart LR
    A["Order Service"] --> D["Shared database"]
    B["Customer Service"] --> D
    C["Nightly billing job"] --> D
```

Each arrow is a dependency on the shared schema, whether or not the service’s API makes that dependency visible.

A shared database does not make every change unsafe: compatible changes can often be deployed in stages. But it requires teams to know and coordinate the database dependencies, and it makes independent change harder.

## Ownership: The Core Idea

A service owns its schema, migrations, indexes, and access rules. Other services do not read or write its tables; they request data or operations through the owner’s contract. The contract might be HTTP, or it might be an event-based interface. The important rule is that callers do not bypass the owner.

In a Spring Boot application using JPA, the service typically has its own datasource and persistence configuration. Its entity mappings describe its own data, not another service’s tables. Its migration scripts belong to that service and run against its store. Give its database user access only to the data it owns, so an accidental cross-service query is rejected by the database.

```mermaid
flowchart LR
    A["Order Service"] -->|"HTTP contract"| B["Customer Service"]
    A --> C["order_db"]
    B --> D["customer_db"]
```

Each service writes to its own store; the customer data is reached through the Customer Service’s contract, not through a database connection from the Order Service.

This boundary trades some local convenience for independent ownership. You give up cross-service SQL joins, cross-service foreign keys, and a single ACID transaction spanning both services. A screen that needs information from both domains must compose it through service contracts or use a purpose-built read model.

## Implementing the Boundary

In the Order Service, store the customer’s identifier as a scalar value. Do not map a `Customer` JPA entity or add a foreign key to the Customer Service’s database. The identifier tells the Order Service which customer an order refers to; it does not give Hibernate permission to load that customer.

The following examples show an order entity and a local repository. The order’s JPA mapping contains no customer relationship.

```java
package com.example.orders;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.math.BigDecimal;
import java.util.UUID;

@Entity
@Table(name = "orders")
public class Order {

    @Id
    private UUID id;

    @Column(nullable = false)
    private UUID customerId;

    @Column(nullable = false)
    private BigDecimal totalAmount;

    @Column(nullable = false)
    private String status;

    protected Order() {
    }

    public Order(UUID id, UUID customerId, BigDecimal totalAmount) {
        this.id = id;
        this.customerId = customerId;
        this.totalAmount = totalAmount;
        this.status = "PENDING";
    }

    public UUID getId() {
        return id;
    }

    public UUID getCustomerId() {
        return customerId;
    }

    public BigDecimal getTotalAmount() {
        return totalAmount;
    }

    public String getStatus() {
        return status;
    }
}
```

```java
package com.example.orders;

import java.util.List;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;

public interface OrderRepository extends JpaRepository<Order, UUID> {

    List<Order> findByCustomerId(UUID customerId);
}
```

The Order Service can call the Customer Service when its workflow needs customer information. This example uses Spring’s `RestClient`; include `spring-boot-starter-restclient` as well as the web MVC and JPA starters. The Customer Service endpoint is assumed to return `200` for an existing customer and `404` otherwise.

```java
package com.example.orders;

import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClient;

@Component
public class CustomerServiceClient {

    private final RestClient restClient;

    public CustomerServiceClient(
            RestClient.Builder builder,
            @Value("${customers.base-url}") String baseUrl) {
        this.restClient = builder.baseUrl(baseUrl).build();
    }

    public boolean customerExists(UUID customerId) {
        try {
            restClient.get()
                    .uri("/customers/{id}", customerId)
                    .retrieve()
                    .toBodilessEntity();
            return true;
        } catch (HttpClientErrorException.NotFound ex) {
            return false;
        }
    }
}
```

A service method can use that answer before saving. The example deliberately keeps the network call outside a transaction controlled by this service; do not hold a database transaction open while waiting for a remote service.

```java
package com.example.orders;

import java.math.BigDecimal;
import java.util.UUID;
import org.springframework.stereotype.Service;

@Service
public class OrderService {

    private final OrderRepository orders;
    private final CustomerServiceClient customers;

    public OrderService(OrderRepository orders, CustomerServiceClient customers) {
        this.orders = orders;
        this.customers = customers;
    }

    public Order placeOrder(UUID customerId, BigDecimal totalAmount) {
        if (!customers.customerExists(customerId)) {
            throw new UnknownCustomerException(customerId);
        }

        Order order = new Order(UUID.randomUUID(), customerId, totalAmount);
        return orders.save(order);
    }

    public static class UnknownCustomerException extends RuntimeException {
        public UnknownCustomerException(UUID customerId) {
            super("No customer with id " + customerId);
        }
    }
}
```

Configure the Order Service with its own database connection. The PostgreSQL driver must also be present at runtime, and a migration should create the schema before Hibernate validates it.

```yaml
spring:
  application:
    name: order-service
  datasource:
    url: jdbc:postgresql://localhost:5432/order_db
    username: order_service
    password: ${ORDER_DB_PASSWORD}
  jpa:
    hibernate:
      ddl-auto: validate

customers:
  base-url: http://localhost:8081
```

The request path makes the boundary clear: the Order Service calls the customer owner, then writes only to its own repository.

```mermaid
sequenceDiagram
    participant Client
    participant Controller as OrderController
    participant Service as OrderService
    participant Customers as Customer Service
    participant Repo as OrderRepository
    Client->>Controller: POST /orders
    Controller->>Service: placeOrder(customerId, amount)
    Service->>Customers: GET /customers/{id}
    Customers-->>Service: 200 or 404
    Service->>Repo: save(order)
    Repo-->>Service: saved order
    Service-->>Controller: order
    Controller-->>Client: 201 Created
```

Only the customer lookup crosses the service boundary; the order write stays within the Order Service’s data store.

## Production Concerns and Pitfalls

### Remote checks are not referential integrity

The existence check is a workflow choice, not a replacement for a foreign key. The customer might be deleted after the check and before the order is saved. The Order Service can still end up with an order referring to a customer that no longer exists.

The call also makes order placement depend on Customer Service availability and response time. Decide whether that dependency is right for the business operation. Some workflows should reject an order if the customer cannot be checked. Others can accept it based on previously known data and reconcile later. In either case, a synchronous check does not make the two databases commit atomically.

### Avoid a distributed N+1

A page that loads 100 orders and then calls the Customer Service once for each customer makes 100 network calls. Prefer an API that can return several requested customers in one call, or build a read model for the page’s needs. Set explicit connection and response timeouts on remote calls using the request factory or HTTP client selected for the application. Decide what the caller does when the remote service is slow or unavailable.

### Enforce access boundaries

Separate schemas on one database server can be a practical starting point, but the services must still have separate database users and restricted grants. If the Order Service’s credentials can read the customer schema, a developer can accidentally re-create the shared database design with a cross-schema query. Separate database servers offer stronger isolation, but ownership is fundamentally about who can access and change the data.

### Plan reporting deliberately

A report across several domains cannot use one operational SQL join. Build an analytics pipeline or a read model for that purpose, with a clear owner and refresh expectations. Giving reporting code broad access to every operational database may seem convenient, but it restores the coupling this pattern is intended to remove.

## What Database per Service Is NOT

### It is not a ban on services knowing about each other

Services can call one another and exchange data. The boundary says to use the owner’s contract instead of bypassing it. A screen needing order totals and customer names can compose responses or read from a purpose-built view.

### It is not a separate database server for every service

A service can own a database, a schema, or another suitably isolated store. Separate servers are not mandatory. Whatever the deployment shape, enforce access so one service cannot casually read or modify another service’s data.

### It is not a requirement to use a different database technology everywhere

A team can use different storage technologies where a workload justifies them, but each technology adds operational work. Choose based on the service’s needs and the team’s ability to run it, not because variety is a goal.

## Putting It All Together

A shared database makes services depend on each other’s tables, even when their application code and deployments are separate. Database per Service makes ownership explicit: the service controls its data and migrations, and other services use its contract. In the Order Service, that means storing `customerId` as a scalar and keeping customer tables out of its JPA model.

The trade-offs are real. Cross-domain joins become API composition or read models; cross-service foreign keys disappear; and a workflow spanning services cannot use one ordinary database transaction. Design those boundaries deliberately, enforce them with database permissions, and choose remote checks only when their availability and consistency costs fit the operation.
