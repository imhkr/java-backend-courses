# DTOs, Mappers and Boundaries

The orders endpoint worked fine with twelve test orders. It returned the objects that Hibernate, the library that loads Java objects from database rows, had already fetched. Then a support account opened a page of fifty orders. The endpoint issued another query for each order’s items while writing the JSON response.

The team fetched the items earlier. That fixed the extra queries, but the response still depended on the shape of the database objects. When a developer added a fraud-review field for an internal workflow, it appeared in the customer response too. Nobody had decided to publish it.

The fix was to give the endpoint its own contract: the fields, types, and meanings that callers can rely on. The endpoint now selects four values for each order summary and returns only those values. It answers “What can this customer see?” without asking Hibernate to explore an order and everything linked to it.

A boundary is the point where data passes between parts of the system with different rules. At the HTTP boundary, the application decides what it accepts from callers and what it exposes to them. A mapper is the code that performs that translation. It makes the decision visible where a reviewer can check it.

**A data transfer object (DTO) is a type that defines the data allowed to cross a particular boundary, independently of how either side stores or processes it.**

## Decide What Crosses the Boundary

Start with an operation, not with a database table. A customer submitting an order supplies a currency. The server generates the order identifier, gets the customer identifier from authentication, and sets the initial status. A customer listing orders needs the order identifier, creation time, status, and currency. The two operations do not need the same fields, even though they use the same table.

An entity is an instance of a Java type mapped for persistence. It has a mapped identifier, and a persistence provider such as Hibernate tracks its state while the instance is managed. A request DTO describes what the caller can propose. A response DTO describes what the caller can observe. Neither should inherit from the entity: inheritance would make storage changes candidates for changes to the HTTP contract.

```mermaid
flowchart LR
    A["Request DTO"] --> B["Application command"]
    B --> C["Order entity"]
    C --> D["Orders table"]
    D --> E["Order summary row"]
    E --> F["Response DTO"]
```
1. `Request DTO` carries the caller’s currency. It goes into `Application command`, the input to the order creation operation, after the endpoint supplies the trusted customer identifier.
2. `Application command` tells the application what to attempt. The application applies its rules and builds an `Order entity`.
3. `Order entity` carries the state Hibernate writes to the `Orders table`. The entity also has internal fields the customer does not need.
4. `Orders table` supplies only the selected columns to `Order summary row`, a projection: a result type built from a subset of the stored data.
5. `Order summary row` is mapped to `Response DTO`, the shape the endpoint sends. This is a separate read path; listing an order does not require loading its entity.

These are not five classes you must create for every field. Give a type its own shape when the caller, rules, or reasons for change differ. A service callable from both HTTP and a scheduled job benefits from a command that does not depend on HTTP. A small internal read endpoint can sometimes use one record as both its query result and response, if the team deliberately couples those shapes. That saves a mapper but means a change to one shape is a change to both.

A useful review question is, “Who gets to change this value?” A customer can propose a currency, but cannot set `status` or `customerId`. Accepting a type that exposes properties the caller should not control creates an accidental assignment risk, often called *mass assignment*. The outbound equivalent is accidental disclosure. Fix both with an explicit list of fields rather than a growing list of exceptions on a shared entity.

**Key points**
- Design each boundary type around an operation and its caller.
- Get identity and server-owned state from trusted code, not from a request body.
- Share shapes only when you are willing to change them together.

## Implement the Order Boundary

This example creates an order header, without pricing or line items, and lists headers for the authenticated customer. It uses Spring MVC for HTTP, Jakarta Bean Validation for input checks, and Spring Data JPA for storage. Use the `spring-boot-starter-webmvc`, `spring-boot-starter-validation`, `spring-boot-starter-security`, and `spring-boot-starter-data-jpa` starters with the PostgreSQL JDBC driver. The example assumes authentication is configured so `Authentication.getName()` is the application’s trusted UUID for a customer. A real application with email or an external account identifier needs an identity lookup instead.

```mermaid
flowchart TD
    A["Orders controller"] --> B["Order mapper"]
    B --> C["Place order command"]
    C --> D["Orders service"]
    D --> E["Order repository"]
    D --> F["Order summary row"]
    F --> B
    B --> G["Order summary response"]
```
1. `Orders controller` receives the validated body and trusted identity, then calls `Order mapper` to translate those inputs.
2. `Order mapper` builds `Place order command`, so the application input no longer depends on the HTTP request type.
3. `Place order command` goes to `Orders service`, which checks whether the currency is supported and chooses the starting order state.
4. `Orders service` passes the new entity to `Order repository` for storage.
5. `Orders service` copies the summary values into `Order summary row`, a plain record that can leave the transaction without carrying database behavior.
6. `Order summary row` goes back through `Order mapper`. The mapper builds `Order summary response`, converting the internal status to a public value.

Put each public type in its own file. The HTTP types use records, whose components give the JSON contract a fixed shape. `@Pattern` checks format, not whether a currency is supported. `@NotBlank` is necessary because a pattern constraint alone accepts `null`.

```java
package com.example.orders;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;

public record CreateOrderRequest(
        @NotBlank @Pattern(regexp = "[A-Z]{3}") String currency
) {}
```

```java
package com.example.orders;

import java.time.Instant;
import java.util.UUID;

public record OrderSummaryResponse(
        UUID orderId,
        Instant createdAt,
        String status,
        String currency
) {}
```

Keep the command free of HTTP annotations. Service callers other than the controller can construct it, so its invariants cannot depend on MVC validation. The compact constructor rejects missing values; the service decides which non-null currencies it accepts.

```java
package com.example.orders;

import java.util.Objects;
import java.util.UUID;

public record PlaceOrderCommand(UUID customerId, String currency) {
    public PlaceOrderCommand {
        Objects.requireNonNull(customerId, "customerId");
        Objects.requireNonNull(currency, "currency");
    }
}
```

The entity has a separate lifecycle. Its internal review field is persisted but never mapped to the customer response. Its factory creates a new order in `RECEIVED` state. JPA uses the protected no-argument constructor when loading an entity; the application uses the factory when opening one.

```java
package com.example.orders;

import jakarta.persistence.Access;
import jakarta.persistence.AccessType;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.time.Instant;
import java.util.UUID;

@Entity
@Table(name = "customer_orders")
@Access(AccessType.FIELD)
public class CustomerOrder {
    public enum State {
        RECEIVED, CANCELLED
    }

    @Id
    private UUID id;

    @Column(nullable = false)
    private UUID customerId;

    @Column(nullable = false)
    private Instant createdAt;

    @Column(nullable = false, length = 3)
    private String currency;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private State state;

    private String fraudReviewNote;

    protected CustomerOrder() {}

    public static CustomerOrder open(UUID customerId, String currency, Instant createdAt) {
        var order = new CustomerOrder();
        order.id = UUID.randomUUID();
        order.customerId = customerId;
        order.currency = currency;
        order.createdAt = createdAt;
        order.state = State.RECEIVED;
        return order;
    }

    public UUID getId() { return id; }

    public UUID getCustomerId() { return customerId; }

    public Instant getCreatedAt() { return createdAt; }

    public String getCurrency() { return currency; }

    public State getState() { return state; }

    public String getFraudReviewNote() { return fraudReviewNote; }
}
```

The query uses JPQL, the Jakarta Persistence query language that refers to entity types and fields rather than SQL tables and columns. A constructor expression, `select new`, instructs Hibernate to assemble records from the selected values. The constructor argument order and types must match. Selecting a projection is different from loading an entity and throwing away fields in Java: the database need not send the unused fields.

```java
package com.example.orders;

import java.time.Instant;
import java.util.UUID;

public record OrderSummaryRow(
        UUID orderId,
        Instant createdAt,
        CustomerOrder.State state,
        String currency
) {}
```

```java
package com.example.orders;

import java.util.List;
import java.util.UUID;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.Repository;
import org.springframework.data.repository.query.Param;

public interface OrderRepository extends Repository<CustomerOrder, UUID> {
    CustomerOrder save(CustomerOrder order);

    @Query("""
            select new com.example.orders.OrderSummaryRow(
                orders.id, orders.createdAt, orders.state, orders.currency)
            from CustomerOrder orders
            where orders.customerId = :customerId
            order by orders.createdAt desc, orders.id desc
            """)
    List<OrderSummaryRow> findSummaries(
            @Param("customerId") UUID customerId, Pageable pageable);
}
```

The service owns the transaction, which groups database work into a unit that commits or rolls back. It sets a fixed `PageRequest` for the newest fifty orders. The identifier breaks ties when two orders share a timestamp. Returning a `List` rather than a `Page` avoids asking for a total count that the endpoint does not display.

```java
package com.example.orders;

import java.time.Instant;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import org.springframework.data.domain.PageRequest;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrdersService {
    private static final Set<String> SUPPORTED_CURRENCIES = Set.of("EUR", "USD");

    private final OrderRepository repository;

    public OrdersService(OrderRepository repository) {
        this.repository = repository;
    }

    @Transactional
    public OrderSummaryRow place(PlaceOrderCommand command) {
        if (!SUPPORTED_CURRENCIES.contains(command.currency())) {
            throw new UnsupportedOrderCurrencyException(command.currency());
        }
        var createdAt = Instant.now().truncatedTo(java.time.temporal.ChronoUnit.MICROS);
        var order = CustomerOrder.open(command.customerId(), command.currency(), createdAt);
        var saved = repository.save(order);
        return new OrderSummaryRow(
                saved.getId(), saved.getCreatedAt(), saved.getState(), saved.getCurrency());
    }

    @Transactional(readOnly = true)
    public List<OrderSummaryRow> recentFor(UUID customerId) {
        return repository.findSummaries(customerId, PageRequest.of(0, 50));
    }
}
```

```java
package com.example.orders;

public class UnsupportedOrderCurrencyException extends RuntimeException {
    public UnsupportedOrderCurrencyException(String currency) {
        super("Unsupported order currency: " + currency);
    }
}
```

This mapper is an ordinary package-private class. It has no database dependency. The exhaustive `switch` leaves no default that might silently publish a new internal state. If the enum gains another value, the compiler makes you decide how to represent it. Mapping `RECEIVED` to `"submitted"` also lets you rename or reorganize the internal state without renaming the public value.

```java
package com.example.orders;

import java.util.UUID;

final class OrderMapper {
    private OrderMapper() {}

    static PlaceOrderCommand toCommand(UUID customerId, CreateOrderRequest request) {
        return new PlaceOrderCommand(customerId, request.currency());
    }

    static OrderSummaryResponse toResponse(OrderSummaryRow row) {
        var status = switch (row.state()) {
            case RECEIVED -> "submitted";
            case CANCELLED -> "cancelled";
        };
        return new OrderSummaryResponse(row.orderId(), row.createdAt(), status, row.currency());
    }
}
```

The controller translates the application’s currency rejection to a client error. It does not catch arbitrary persistence failures and label them as bad input. The `201 Created` response contains the created summary; the example does not advertise an order-detail URL it has not implemented.

```java
package com.example.orders;

import jakarta.validation.Valid;
import java.util.List;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/orders")
public class OrdersController {
    private final OrdersService service;

    public OrdersController(OrdersService service) {
        this.service = service;
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    public OrderSummaryResponse create(
            @Valid @RequestBody CreateOrderRequest request, Authentication authentication) {
        var customerId = UUID.fromString(authentication.getName());
        return OrderMapper.toResponse(service.place(OrderMapper.toCommand(customerId, request)));
    }

    @GetMapping
    public List<OrderSummaryResponse> recent(Authentication authentication) {
        var customerId = UUID.fromString(authentication.getName());
        return service.recentFor(customerId).stream().map(OrderMapper::toResponse).toList();
    }

    @ExceptionHandler(UnsupportedOrderCurrencyException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ProblemDetail unsupportedCurrency(UnsupportedOrderCurrencyException exception) {
        return ProblemDetail.forStatusAndDetail(HttpStatus.BAD_REQUEST, exception.getMessage());
    }
}
```

The body `{"currency":"usd"}` fails HTTP validation. The body `{"currency":"GBP"}` passes the format check but fails the application rule. A body with `"currency":"USD"` reaches order creation. Whether the JSON reader rejects or ignores additional properties is a separate contract choice. In either case, a submitted `customerId` or `status` cannot populate the record; neither is a component.

**Key points**
- Validate request format at the HTTP boundary and enforce business rules in the application.
- Select the columns you need instead of relying on a mapper to hide over-fetching.
- Map internal states to public values explicitly.

## Under the Hood

At startup, Spring MVC’s `RequestMappingHandlerMapping` discovers the controller methods and registers mappings for `POST /orders` and `GET /orders`. `RequestMappingHandlerAdapter` supplies the machinery to resolve method arguments and handle return values. That setup is reused across requests; the application does not rediscover controller methods for every order.

Spring Data JPA creates a proxy, an object that implements `OrderRepository` and routes calls to repository implementations. Its metadata links `findSummaries` to the declared JPQL. Hibernate builds metadata for `CustomerOrder`, including which columns store each attribute and how the enum is represented. These startup structures describe how to run the query; they do not hold a customer’s query results.

Spring also wraps `OrdersService` with a transaction proxy. The controller receives that proxy through constructor injection. A call from the controller crosses the proxy, which is why the service transaction applies. Calling `this.recentFor(...)` from a method on the same service would not cross that boundary. The annotations are instructions for the proxy, not instructions the Java compiler weaves into the method body.

```mermaid
sequenceDiagram
    participant MVC as MVC
    participant Ctrl as Controller
    participant Proxy as Service proxy
    participant Tx as JpaTransactionManager
    participant Svc as OrdersService
    participant Repo as Repository proxy
    participant ORM as Hibernate
    participant DB as PostgreSQL
    MVC->>Ctrl: Call recent
    Ctrl->>Proxy: Call recentFor
    Proxy->>Tx: Begin transaction
    Tx->>ORM: Begin JPA transaction
    Tx-->>Proxy: Transaction ready
    Proxy->>Svc: Invoke recentFor
    Svc->>Repo: Call findSummaries with customer ID and page bounds
    Repo->>ORM: Set query parameter and bounds, then execute
    ORM->>DB: Execute SQL with JDBC-bound parameters
    DB-->>ORM: Return selected column values
    ORM-->>Repo: Return projection records
    Repo-->>Svc: Return summary rows
    Svc-->>Proxy: Return summary rows
    Proxy->>Tx: Commit transaction
    Tx->>ORM: Commit JPA transaction
    ORM->>DB: Commit via JDBC
    DB-->>ORM: Acknowledge commit
    ORM-->>Tx: Commit complete
    Tx-->>Proxy: Transaction complete
    Proxy-->>Ctrl: Return plain projection records
    Ctrl-->>MVC: Return mapped response records
```
1. `MVC` resolves the `Authentication` argument from the request principal and invokes `Controller`. This `GET` has no JSON request body to read.
2. `Controller` calls the `Service proxy` with the customer identifier.
3. With no existing transaction for this call, the proxy’s `TransactionInterceptor` asks `JpaTransactionManager` to begin one. Hibernate participates through the transaction’s entity manager.
4. The proxy invokes `OrdersService`. The service calls the repository proxy, whose query implementation sets the customer parameter and page bounds before executing the JPA query.
5. `Hibernate` uses JDBC to execute SQL with bound parameters. The query filters by customer, orders the rows, and limits the results.
6. `PostgreSQL` returns the selected column values, not order entities or item collections.
7. `Hibernate` constructs an `OrderSummaryRow` per result. The repository and service return the list to the proxy. These records were never managed entities.
8. On successful service return, `TransactionInterceptor` asks `JpaTransactionManager` to commit the JPA transaction. The proxy waits for completion before returning to the controller.
9. The proxy returns the plain projection records. They hold no entity-manager reference and cannot trigger lazy loading.
10. `Controller` maps the rows to public response records and returns them to `MVC`, which writes them as JSON.

The normal servlet request here runs synchronously on a request thread. `TransactionInterceptor` wraps the service invocation; `JpaTransactionManager` makes an `EntityManager` available to the current thread for the transaction. The entity manager is the JPA interface for managing entities and executing queries. Hibernate backs it with a persistence context, which tracks managed entity instances by identity. The summary query does not add `CustomerOrder` instances to that context: Hibernate reads the result columns from the JDBC result set and calls the record constructor. The request thread waits for the database; a DTO does not make the database call asynchronous.

On a `POST`, `RequestResponseBodyMethodProcessor` resolves `@RequestBody`. It uses an HTTP message converter to read JSON with Jackson into `CreateOrderRequest` and applies validation because the parameter is annotated with `@Valid`. Malformed JSON fails during conversion. A well-formed JSON object such as `{"currency":"usd"}` binds to the record but fails validation. A top-level JSON string such as `"usd"` fails conversion because this request expects an object. Neither failure reaches `OrdersService`.

The write path does manage an entity. With the example’s application-assigned, non-null identifier, no version attribute, and no custom new-entity detection, Spring Data JPA’s `SimpleJpaRepository.save` takes the `EntityManager.merge` branch rather than `persist`. Hibernate can issue a lookup to resolve the identity. The object returned by `merge` is the managed copy, which is why the service reads `saved`, not the argument it passed to `save`. Do not assume one `INSERT` and no other SQL just because the Java code says `save` once.

The persistence context accumulates changes. A flush synchronizes those changes with the database; commit makes the transaction’s changes durable according to the database configuration. The service can construct a summary before the flush, but its proxy does not hand that summary to the controller if commit fails. If a response needs a database-generated or normalized value, make sure you actually read that value back. Copying a Java field before the transaction completes is not a substitute.

After the controller returns, `RequestResponseBodyMethodProcessor` also handles the response body. Spring MVC chooses an HTTP message converter for the response media type. `JacksonJsonHttpMessageConverter` uses Jackson 3 to serialize the records. The response has only scalar values such as `UUID`, `Instant`, and `String`, so there is no association for Jackson to traverse and no database query for it to trigger.

### See It Yourself

Put this configuration in a local `application.yml`. Turning off Open EntityManager in View closes the request-wide persistence access that could otherwise allow entity loading after the service transaction. The logging levels show Hibernate SQL, parameter bindings, and JPA transaction activity. Keep binding logs local: other queries may bind customer data or secrets.

```yaml
spring:
  jpa:
    open-in-view: false

logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
    org.springframework.orm.jpa.JpaTransactionManager: DEBUG
```

Call `GET /orders` for a customer who has several orders. Set breakpoints in `OrdersService.recentFor`, `OrderMapper.toResponse`, and `RequestResponseBodyMethodProcessor.handleReturnValue`. Expect a bounded query that selects four columns, no accompanying count query for this method, and transaction completion before the first response mapping. Then create an order and compare its SQL and transaction logs with the read path. Use the actual SQL the provider logs; do not infer exact SQL from the JPQL spelling.

**Key points**
- Startup builds routing, proxy, and persistence metadata; requests supply values and execute the work.
- The service proxy completes its transaction before the controller maps the result.
- A scalar constructor projection is not a managed entity and cannot initiate a lazy load during serialization.

## Keep Boundaries Predictable Under Load

The wrong solution often looks simpler: return an entity and let JSON find its fields. This method compiles. It also makes `getCustomerId()` and `getFraudReviewNote()` candidates for serialization when the intended contract contains neither. The example intentionally has no route.

```java
package com.example.orders;

public final class UnsafeOrderResponse {
    public CustomerOrder body(CustomerOrder order) {
        return order; // Publishes getters instead of choosing response fields.
    }
}
```

The right solution returns the response type. When the application already has the summary row, mapping it needs no database access. This is the same pattern the real controller uses.

```java
package com.example.orders;

public final class ExplicitOrderResponse {
    public OrderSummaryResponse body(OrderSummaryRow row) {
        return OrderMapper.toResponse(row); // Publishes only the summary contract.
    }
}
```

A separate response class fixes the publication boundary, but it does not automatically fix query cost. Suppose a future detail response includes order items and the mapper calls an entity getter for a lazy collection. *Lazy* means the collection is loaded when used rather than when the order is fetched. If fifty orders are returned and each collection is initialized by a separate query, that can be one query for the orders plus fifty for the items: the *N+1* pattern. Running the mapper in the transaction avoids the missing-session failure, not the fifty queries.

```mermaid
flowchart TD
    A["Response needs items"] --> B{"List or detail"}
    B -->|List| C["Page order summaries"]
    C -->|Selected IDs| D["Fetch items for selected IDs"]
    C -->|Ordered parent summaries| F["Assemble response DTOs"]
    D -->|Item rows| F
    B -->|Detail| E["Fetch one authorized order with items"]
    E --> F
```
1. `Response needs items` means the four-column summary is no longer enough. Start at `List or detail` because retrieving one order and retrieving a bounded list have different costs.
2. On `List`, `Page order summaries` selects the parent fields, including IDs, for a bounded set of the customer’s orders in the requested order.
3. `Fetch items for selected IDs` retrieves the children for those orders together. Keep the parent summaries in their original order; an `IN` predicate does not preserve the order of its input identifiers.
4. On `Detail`, `Fetch one authorized order with items` retrieves the parent and its children. There is no parent-page limit to apply to a joined result, but a very large child collection can still require a separate endpoint.
5. `Assemble response DTOs` attaches the grouped items to the parent summaries, preserving parent order and retaining orders with no items.

Avoid combining a parent page with a collection fetch join, a query that loads parents and their collection elements from joined rows. A parent with twenty items occupies twenty joined rows. Limiting those rows cannot safely produce a complete page of parents. With Hibernate 7.4, a paged collection fetch join can even silently return all rows if the same JPQL ran unpaged first. Page parent identifiers first, or consider batch fetching, which initializes several lazy associations together rather than one at a time. Paging parents bounds their count, not the total number of children.

The summary query has its own production concern: returning fifty rows does not guarantee PostgreSQL reads only fifty. Given the table and column names produced by Boot’s default naming in this example, a migration can add an index matching the equality filter and the ordering. Check the plan with `EXPLAIN (ANALYZE, BUFFERS)` on representative data; `ANALYZE` in that command actually runs the query.

```sql
CREATE INDEX customer_orders_recent_idx
    ON customer_orders (customer_id, created_at DESC, id DESC);
```

The index costs storage and work on writes. Keep it if the plan and workload justify it. If callers later need to walk beyond the latest fifty, consider a cursor containing the last returned timestamp and identifier. A cursor uses the last row’s sort values to continue the query. It avoids asking the database to skip a growing number of rows and reduces some paging shifts during inserts. It does not create a stable snapshot across requests.

**Key points**
- An explicit response shape controls exposure, not the cost of fetching the data.
- Keep database I/O out of mappers; plan queries from the fields the endpoint needs.
- Bound both parent results and child data when you return collections.

## What DTOs, Mappers and Boundaries Are NOT

```mermaid
flowchart TD
    A["Boundary contract"] --> B["Field selection"]
    A --> C["Row authorization"]
    A --> D["Explicit update semantics"]
```
1. `Boundary contract` defines what crosses the endpoint. It gives `Field selection`, `Row authorization`, and `Explicit update semantics` different jobs.
2. `Field selection` makes the public fields deliberate. It does not require a duplicate class for each layer.
3. `Row authorization` uses the trusted caller identity and an access rule to determine which orders the caller may access. In this example, the query checks that each order belongs to the authenticated customer.
4. `Explicit update semantics` determine which changes to apply and what absent values mean. Copying matching properties cannot make those decisions.

### Not a Class for Every Layer

A mapper that copies the same four fields through four types creates four places to edit, not four independent contracts. Pay for the extra type when you need independence. In the example, `OrderSummaryRow` carries an internal enum while `OrderSummaryResponse` carries public strings. Keeping those shapes apart prevents a persistence rename from setting the public vocabulary.

### Not Authorization

Leaving `customerId` out of `OrderSummaryResponse` does not authorize the read. The query’s `where orders.customerId = :customerId` clause restricts which rows can leave the database for this caller. Do the same for detail reads and writes. Loading by order ID alone and mapping to a tiny DTO can still disclose another customer’s order.

### Not an Automatic Update Policy

For a partial update, an absent property can mean “leave it alone,” while an explicit JSON `null` can mean “clear it.” A nullable Java field by itself generally does not encode that distinction. Use a request type that preserves presence if the contract needs both cases, or use a narrow operation such as cancel order that needs neither. Do not copy every matching property onto a managed entity: Hibernate can detect the resulting changes and flush them even if your update method never explicitly calls `save`.

**Key points**
- Separate types when their contracts need to evolve independently.
- Authorize the operation and the row; a DTO does neither by itself.
- Define update behavior before writing the mapper.

## Putting It All Together

Review a boundary in both directions. For input, ask who owns each value, which checks apply regardless of transport, and which state changes the use case permits. For output, ask who can see each row, which columns supply the response, and whether producing it needs more database work after the service returns.

```mermaid
flowchart LR
    A["Input contract"] --> B["Application rules"]
    B --> C["Scoped query or write"]
    C --> D["Explicit mapping"]
    D --> E["Output contract"]
```
1. `Input contract` parses the fields a caller may submit. It passes validated input and trusted identity to `Application rules`.
2. `Application rules` decide whether the operation can proceed. On creation, they reject unsupported currencies and choose initial state.
3. `Scoped query or write` applies the accepted operation to the right customer’s data and returns the values required by the response.
4. `Explicit mapping` translates those values, including the public status name, without fetching more data.
5. `Output contract` is the JSON shape the caller can rely on. Changing it is an API decision, not a side effect of editing the database model.

Test each promise where it can fail. A mapper test can pin the public status and catch an accidental change without starting Spring. An MVC test can send invalid JSON and assert that it never reaches the service; it can also assert that the outbound JSON has no `fraudReviewNote`. A PostgreSQL integration test should insert orders for two customers and verify that the query returns only the authenticated customer’s rows, with the expected limit and tie ordering. These tests catch different regressions. A passing mapper test says nothing about the repository’s customer filter.

```java
package com.example.orders;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.time.Instant;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class OrderMapperTest {
    @Test
    void exposesThePublicStatusRatherThanTheStoredStateName() {
        var orderId = UUID.fromString("ec442ae1-07a0-4fa3-a7d1-950557a04cea");
        var createdAt = Instant.parse("2026-12-01T10:00:00Z");
        var row = new OrderSummaryRow(orderId, createdAt, CustomerOrder.State.RECEIVED, "USD");

        assertEquals(
                new OrderSummaryResponse(orderId, createdAt, "submitted", "USD"),
                OrderMapper.toResponse(row));
    }
}
```

When a new requirement arrives, change the smallest relevant contract. A fraud-review field can be added to storage without touching the customer endpoint. A customer request for item counts can be answered by extending the query and response without loading item entities. A new public status needs a deliberate mapping and a compatibility check with callers. The boundary pays for itself when these changes stop arriving as one package.

**Key points**
- Review accepted fields, authorized rows, fetched columns, and published fields separately.
- Test mapping, HTTP behavior, and query behavior at the layers that own them.
- Make a new public field or value an explicit contract change.
