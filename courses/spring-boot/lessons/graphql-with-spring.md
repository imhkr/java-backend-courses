# GraphQL with Spring

The fulfillment team’s order page starts with `GET /orders/1001`. The response has the order status and a customer ID, so the page makes a second request for the customer’s name. The same team’s order list needs the status but not the customer at all.

You could put the customer in every order response. That saves a request on the detail page, but now the list pays for data it never displays. Or you could add a detail-specific endpoint. That can be the right answer, but every new combination then needs another endpoint or another option on an existing one.

With GraphQL, both screens use the same contract. The list asks for order IDs and statuses. The detail page asks for a status and a customer name. The server decides how to obtain those values and which callers may see them.

The detail page gets one response, but one HTTP request does not guarantee one database query. If the list later asks for customer names, loading a customer separately for each order can make the new endpoint slower than the old ones.

**GraphQL is a typed API in which the client selects fields from a server-defined schema and the server resolves those fields into a response.**

## Start With the Contract

A *schema* declares the fields clients may request, the arguments those fields accept, and the types they return. An *operation* is a client’s request against that schema. A query reads data; a mutation requests a change. We’ll build two query entry points for the fulfillment screens.

Put this schema in `src/main/resources/graphql/orders.graphqls`. The notation is GraphQL’s Schema Definition Language, or SDL.

```graphql
type Query {
  order(id: ID!): Order
  orders(limit: Int!): [Order!]!
}

type Order {
  id: ID!
  status: String!
  customer: Customer
}

type Customer {
  id: ID!
  name: String!
}
```

`Query` is the starting type for reads. The `!` in `id: ID!` requires the caller to supply a non-null ID. The absence of `!` after `Order` lets `order` return `null`, which this API uses when an order does not exist. An `ID` represents identity, not a number to do arithmetic on; use JSON strings for order IDs.

`[Order!]!` promises a non-null list with no null elements. An empty list is valid. `customer: Customer` makes the relationship nullable, so missing customer data need not erase the order status. Once the server returns a `Customer`, however, `name: String!` requires a name. These choices determine how much of a response survives a field failure.

```mermaid
flowchart TD
    List["Order list"] --> Orders["Query.orders"]
    Detail["Order detail"] --> Order["Query.order"]
    Orders --> Fields["Order fields"]
    Order --> Fields
    Fields --> Scalars["id and status"]
    Fields --> Customer["Customer fields"]
```
1. **Order list** starts at **Query.orders**, passing the maximum number of orders it wants.
2. **Order detail** starts at **Query.order**, passing the ID of the order being viewed.
3. **Query.orders** returns a list whose items expose **Order fields**.
4. **Query.order** returns one object with the same **Order fields**, or `null` when there is no match.
5. **Order fields** exposes **id and status**, which are scalar fields: their values have no nested fields.
6. **Order fields** also exposes **Customer fields** through `customer`. The server resolves that relationship only when the operation selects it.

Here is the detail operation. The dollar-prefixed name declares a *variable*, a value supplied separately from the query text. The braces after `order` and `customer` contain *selection sets*, the fields the client wants at those levels.

```graphql
query OrderDetail($orderId: ID!) {
  order(id: $orderId) {
    status
    customer {
      name
    }
  }
}
```

Supply `{"orderId":"1001"}` as the variables. This operation does not ask for either object’s `id`, so neither appears in the response. The server may still use those IDs internally. A selection set defines the response shape; it does not tell the database which columns to read.

**Key points**
- The schema defines what a client can ask for; the operation defines what it asks for now.
- Nullability is part of the contract and controls how far field failures can spread.
- A smaller response does not necessarily mean less work in the database.

## Build the Order API

Use `spring-boot-starter-graphql` for Spring for GraphQL and `spring-boot-starter-webmvc` for HTTP on the servlet stack. In a Maven project managed by Spring Boot `4.2.0`, add these dependencies to your `pom.xml`. Boot manages their versions.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-graphql</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
</dependencies>
```

The application below uses fixed data so you can trace GraphQL execution without a database. Each public Java type goes in its own file under `src/main/java/com/example/orders/`. The application class starts Boot and scans that package for components.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}
```

`Order` stores the foreign ID, not the customer object. This makes the cost of resolving `customer` visible: the controller has to request it explicitly. The backing lists and maps are immutable, so the singleton service can share them across concurrent requests.

```java
package com.example.orders;

public record Order(String id, String status, String customerId) {
}
```

```java
package com.example.orders;

public record Customer(String id, String name) {
}
```

```java
package com.example.orders;

import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

import org.springframework.stereotype.Service;

@Service
public class OrderCatalog {

    private final List<Order> orders = List.of(
            new Order("1001", "PACKED", "501"),
            new Order("1002", "SHIPPED", "501"),
            new Order("1003", "PENDING", "502"),
            new Order("1004", "PENDING", "503"));

    private final Map<String, Customer> customers = Map.of(
            "501", new Customer("501", "Ada Chen"),
            "502", new Customer("502", "Marisol Vega"));

    public Order findOrder(String id) {
        return orders.stream()
                .filter(order -> order.id().equals(id))
                .findFirst()
                .orElse(null);
    }

    public List<Order> findOrders(int limit) {
        return orders.stream().limit(limit).toList();
    }

    public Map<String, Customer> findCustomers(Collection<String> ids) {
        Map<String, Customer> found = new HashMap<>();
        ids.stream()
                .distinct()
                .map(customers::get)
                .filter(Objects::nonNull)
                .forEach(customer -> found.put(customer.id(), customer));
        return found;
    }
}
```

A *resolver* is code that supplies the value of a schema field. `@QueryMapping` maps a controller method to a field on `Query`. `@Argument("id")` binds the GraphQL argument by name. The explicit names make that binding independent of Java compiler parameter-name settings.

`@BatchMapping` resolves the same field for multiple parent objects in a group. Here the parent is `Order`, and the field is `customer`. The return map associates each order with its customer. Omitting an order from the map leaves the nullable `customer` field as `null`.

```java
package com.example.orders;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import graphql.GraphqlErrorBuilder;
import graphql.execution.DataFetcherResult;
import graphql.schema.DataFetchingEnvironment;
import org.springframework.graphql.data.method.annotation.Argument;
import org.springframework.graphql.data.method.annotation.BatchMapping;
import org.springframework.graphql.data.method.annotation.QueryMapping;
import org.springframework.stereotype.Controller;

@Controller
public class OrderController {

    private final OrderCatalog catalog;

    public OrderController(OrderCatalog catalog) {
        this.catalog = catalog;
    }

    @QueryMapping
    public Order order(@Argument("id") String id) {
        return catalog.findOrder(id);
    }

    @QueryMapping
    public DataFetcherResult<List<Order>> orders(
            @Argument("limit") int limit, DataFetchingEnvironment environment) {

        if (limit < 1 || limit > 50) { // Bound work before reading orders.
            return DataFetcherResult.<List<Order>>newResult()
                    .error(GraphqlErrorBuilder.newError(environment)
                            .message("limit must be between 1 and 50")
                            .build())
                    .build();
        }

        return DataFetcherResult.<List<Order>>newResult()
                .data(catalog.findOrders(limit))
                .build();
    }

    @BatchMapping(typeName = "Order", field = "customer")
    public Map<Order, Customer> customers(List<Order> orders) {
        Map<String, Customer> byId = catalog.findCustomers(
                orders.stream().map(Order::customerId).toList());

        Map<Order, Customer> byOrder = new HashMap<>();
        for (Order order : orders) {
            Customer customer = byId.get(order.customerId());
            if (customer != null) {
                byOrder.put(order, customer);
            }
        }
        return byOrder;
    }
}
```

`Int!` checks that `limit` is present and is a valid GraphQL integer. It does not enforce the application’s range. `DataFetcherResult` carries a field’s value and any GraphQL errors produced while resolving it. Here an out-of-range limit supplies an error at the `orders` field and no data for that field. Since `Query.orders` is non-null, that failure propagates to the root and the response has `data: null`. That is different from returning an empty list for a valid request with no matching orders.

```mermaid
flowchart TD
    Request["Valid selection of Query.orders"] --> Root["OrderController.orders"]
    Root --> Limit{"limit in 1 through 50?"}
    Limit -->|No| Error["Execution error; data is null"]
    Limit -->|Yes| Catalog["OrderCatalog.findOrders"]
    Catalog --> Fields["Resolve selected Order fields"]
    Fields -->|If selected| Scalars["Read id and status"]
    Fields -->|If customer is selected| Batch["OrderController.customers"]
    Batch --> Lookup["OrderCatalog.findCustomers"]
    Lookup --> Map["Controller maps customers to parent orders"]
    Map --> Complete["Complete customer or return null if absent"]
```
1. Spring binds `limit` and invokes `OrderController.orders`. An out-of-range value produces an execution error without calling the catalog.
2. For an in-range limit, `OrderCatalog.findOrders` supplies the parent orders. GraphQL resolves the selected scalar fields independently of whether `customer` is selected.
3. If `customer` is selected, Spring invokes `OrderController.customers` for each dispatched batch. The method calls `OrderCatalog.findCustomers` once for that batch and maps the returned customers to their parent orders.
4. GraphQL resolves the selected fields of each returned customer. If a parent has no matching customer, its `customer` field is `null`.

Start the application and send the detail operation to Boot’s default `/graphql` endpoint. The `Accept` header asks for the GraphQL response media type, which also helps distinguish request errors from execution errors.

```bash
mvn spring-boot:run
```

```bash
curl -sS http://localhost:8080/graphql \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/graphql-response+json' \
  --data '{"query":"query OrderDetail($orderId: ID!) { order(id: $orderId) { status customer { name } } }","variables":{"orderId":"1001"}}'
```

```json
{
  "data": {
    "order": {
      "status": "PACKED",
      "customer": {
        "name": "Ada Chen"
      }
    }
  }
}
```

**Key points**
- Spring maps controllers to schema fields, not to one HTTP route per operation.
- `@Argument` binds input; a separate range check bounds the amount of work.
- `@BatchMapping` loads a relationship when selected, without a lookup per parent.

## Under the Hood

### Startup: Turn the Schema Into Executable Fields

Spring for GraphQL builds a `GraphQlSource` at startup. It provides the GraphQL Java `GraphQL` engine and its compiled `GraphQLSchema`. GraphQL Java parses the SDL into a `TypeDefinitionRegistry`, which holds declarations such as `Query`, `Order`, and their fields. Those declarations describe legal requests, but they do not say how to load an order.

Spring’s `AnnotatedControllerConfigurer` discovers annotated controller methods and contributes *runtime wiring*: the association between schema coordinates such as `Query.order` and executable code. GraphQL Java calls that code through its `DataFetcher` interface. A `GraphQLCodeRegistry` holds the registered field fetchers and identifies them by the parent type and field name.

For `Order.customer`, Spring wires a fetcher that delegates to a *data loader*, an object that queues keys and can ask for several values at once. The corresponding batch function is registered through Spring’s `BatchLoaderRegistry`; the registration is shared, but the loader’s queued keys and cached results are not. GraphQL Java creates the executable schema from the type definitions and the wiring. None of this reads the order catalog for a client.

### Request Time: Validate, Resolve, Complete

This trace shows a valid `Query.orders` request with an in-range `limit`.

```mermaid
sequenceDiagram
    participant HTTP as HTTP handler
    participant SVC as GraphQL service
    participant GQL as GraphQL engine
    participant CTL as Order controller
    participant DL as Data loader
    HTTP->>SVC: Execute request through web interception chain
    SVC->>GQL: Execute with loaders
    GQL->>GQL: Parse and validate document
    GQL->>GQL: Select operation and coerce variables
    GQL->>CTL: Fetch Query.orders through Spring field fetcher
    CTL-->>GQL: Return DataFetcherResult containing parent orders
    GQL->>GQL: Resolve selected Order fields
    opt Order.customer is selected
        GQL->>DL: Queue parent Order keys through customer fetcher
        GQL->>DL: Dispatch queued loads
        DL->>CTL: Fetch customer batch through registered batch function
        CTL-->>DL: Return keyed customers
        DL-->>GQL: Complete pending customer futures
        GQL->>GQL: Complete selected customer fields
    end
    GQL-->>SVC: Return execution result
    SVC-->>HTTP: Return response through web interception chain
```
1. **HTTP handler** is Spring’s `GraphQlHttpHandler` for MVC. It reads the JSON envelope containing the operation text, variables and optional operation name. It passes the request through the web interception chain to **GraphQL service**.
2. **GraphQL service**, implemented by `DefaultExecutionGraphQlService`, prepares a GraphQL Java `ExecutionInput`, registers loaders for that execution, and calls `GraphQL.executeAsync` on **GraphQL engine**.
3. **GraphQL engine** parses and validates the document, selects the operation, and coerces its variables before fetching fields. An unknown field or invalid required variable stops the request before the controller runs.
4. **GraphQL engine** invokes the fetcher for `Query.orders`. Spring binds `limit` and invokes **Order controller**.
5. **Order controller** checks the limit and returns a `DataFetcherResult` containing the parent orders in this successful case. **GraphQL engine** uses that list to resolve the selected fields for each element.
6. For each selected `Order.customer`, **GraphQL engine** reaches the registered fetcher, which queues the parent order as a key in **Data loader**. Each load returns a future, a handle for a result that may not be ready yet.
7. **GraphQL engine** coordinates dispatch so **Data loader** can submit the accumulated keys together instead of issuing a call immediately for each parent.
8. **Data loader** invokes the batch function that Spring registered for **Order controller**.
9. **Order controller** returns a map keyed by `Order` to **Data loader**. The catalog looks up each distinct customer ID once and the controller maps the result back to every corresponding parent.
10. **Data loader** completes the pending futures for **GraphQL engine**. The engine completes nested fields such as `Customer.name` and applies the schema’s nullability rules.
11. **GraphQL engine** returns an `ExecutionResult` to **GraphQL service**. It contains the response data and any errors accumulated during execution.
12. **GraphQL service** returns the response to **HTTP handler**. MVC writes the GraphQL response as JSON.

For simple fields such as `Order.status` and `Customer.name`, no controller mapping is needed. GraphQL Java’s default `PropertyDataFetcher` can read the record accessors `status()` and `name()` from the parent objects. A client alias changes the key in the response, not the schema coordinate used to find the fetcher. For example, `state: status` still reads the `status` field.

The loader’s cache is scoped to the execution. If the same `Order` key is loaded twice, the loader can reuse the pending future or its result. Orders `1001` and `1002` have different parent keys, even though both refer to customer `501`. The `distinct()` in `findCustomers` is what avoids looking up `501` twice within that batch. A batch is not a promise that every load anywhere in a nested operation will dispatch together; later fields can depend on results that are not available yet.

`executeAsync` lets GraphQL Java compose field results that complete at different times. It does not give every resolver a new thread. The servlet request starts on a container thread, and synchronous code occupies whichever thread invokes it. Work that completes asynchronously can continue on the completing thread. Replacing the in-memory lookup with blocking JDBC still consumes a thread and a database connection while the query runs. Returning a future does not itself move that work or bound its concurrency.

### See It Yourself

Set breakpoints in `OrderController.orders`, `OrderController.customers`, and `OrderCatalog.findCustomers`. Run these two operations against the same application:

```bash
curl -sS http://localhost:8080/graphql \
  -H 'Content-Type: application/json' \
  --data '{"query":"{ orders(limit: 4) { id status } }"}'

curl -sS http://localhost:8080/graphql \
  -H 'Content-Type: application/json' \
  --data '{"query":"{ orders(limit: 4) { id customer { name } } }"}'
```

The first request reaches `orders` but never reaches either customer breakpoint. The second reaches `customers` with four orders and `findCustomers` with IDs `501`, `501`, `502`, and `503`; the lookup deduplicates them. Order `1004` has `customer: null` because the fixed data has no customer `503`. Replace `name` with `fullName` and rerun the second request. Schema validation rejects the selection before even the `orders` breakpoint.

**Key points**
- Startup builds one executable schema and wires schema fields to fetchers.
- Each execution gets its own loader registry, queued keys, and results.
- Query validation runs before fetchers; field completion applies nullability afterward.
- Asynchronous execution can compose results without making blocking I/O nonblocking.

## Keep Work and Failures Bounded

### Batch the I/O, Not Just the Java Calls

The tempting implementation is a dedicated `@SchemaMapping`, which maps a method to a field on a particular type. The following is an alternative to `OrderController.customers`, not a controller to add alongside it. Both would claim the same field.

```java
package com.example.orders;

import java.util.List;

import org.springframework.graphql.data.method.annotation.SchemaMapping;
import org.springframework.stereotype.Controller;

@Controller
public class PerOrderCustomerController {

    private final OrderCatalog catalog;

    public PerOrderCustomerController(OrderCatalog catalog) {
        this.catalog = catalog;
    }

    @SchemaMapping(typeName = "Order", field = "customer")
    public Customer customer(Order order) {
        return catalog.findCustomers(List.of(order.customerId()))
                .get(order.customerId()); // One lookup per parent order.
    }
}
```

In memory, four single-ID lookups are cheap. With a database repository making one query per lookup, a request for 50 orders can issue one query for the orders and 50 more for their customers. This is the *N+1 problem*: one initial read followed by one more read per item. Under concurrent traffic, the extra reads keep connections busy and make unrelated requests wait for a connection.

The `@BatchMapping` version gives the storage layer the full set of IDs. In a database-backed implementation, replace the catalog’s in-memory batch with a set query. For this fixture, the SQL shape is:

```sql
SELECT id, name
FROM customers
WHERE id IN ('501', '502', '503');
```

Bind IDs as parameters in application code rather than constructing the statement from strings supplied by clients. The important change is one set query, not fifty queries hidden inside a batched Java method. If a loader can receive more keys than a downstream system can accept, cap the batch size or split the lookup into bounded chunks.

### Bound the Whole Operation

The `limit` check caps one call to `Query.orders`. It does not cap the number of root fields in the operation. An *alias* gives a selection a different response key; a client can use aliases to submit multiple list selections in one request:

```graphql
query TwoLists {
  first: orders(limit: 50) {
    id
  }
  second: orders(limit: 49) {
    id
    customer {
      name
    }
  }
}
```

Both arguments pass validation. The server still performs two root lookups, and the second selection adds customer work. In a larger schema, nested lists multiply the possible work. Depth limits restrict nesting, but shallow operations can still be wide. GraphQL Java provides `MaxQueryDepthInstrumentation` and `MaxQueryComplexityInstrumentation`; complexity is an estimated cost for the selected fields. A useful estimate for a list accounts for its requested size as well as the cost of its child fields. An estimate that treats a list of 50 like one scalar field misses what you’re trying to protect.

Choose limits against real client operations, then measure. Track operation latency and the number of database calls, not just request count. All these operations arrive at `/graphql`, so HTTP route metrics alone cannot tell you whether the expensive work comes from order lists or order details. Use bounded labels for metrics rather than arbitrary client-provided operation names, IDs, or query text.

### Keep Errors and Permissions at the Right Level

A malformed or invalid operation fails before execution. A field that fails *during* execution can leave a response with both `data` and `errors`. For instance, if the customer lookup fails while resolving `Order.customer`, the application can report an error at that field’s path and preserve `Order.status`. By contrast, order `1004` has a missing customer by design: `customer: null` with no error. Teach clients to check the GraphQL error list, not just the HTTP status.

```mermaid
flowchart TD
    Request["GraphQL document and inputs"] --> Valid{"Ready for field execution?"}
    Valid -->|No| Reject["Request errors; no data entry"]
    Valid -->|Yes| Execute["Fetch selected fields"]
    Execute --> Complete["Complete fields and apply nullability"]
    Complete --> Outcome{"Any execution errors?"}
    Outcome -->|No| Data["Data"]
    Outcome -->|Yes| Errors["Errors and data; data may be null"]
```
1. Before any fetcher runs, GraphQL parses and validates the document, selects the operation, and coerces its variables.
2. If any of those steps fails, the response reports request errors and has no `data` entry.
3. Otherwise, GraphQL fetches and completes the selected fields. An allowed null, such as an absent customer, does not add an error.
4. A fetch failure or a null at a non-null field produces an error at the failed field’s response path. A non-null violation propagates to the nearest nullable ancestor or sets `data` to `null` at the root.
5. The response contains the data that survives completion and any execution errors.

Authentication establishes who the caller is. Authorization decides which records and fields that caller may see. Restricting access to `/graphql` can handle the first step, but it does not decide whether the caller owns order `1001` or can see the customer’s name. In a multi-tenant system, scope order and customer reads to the authorized tenant in the service or repository. Apply that scope to batched lookups too. The fixture has no tenant model; do not copy its unrestricted reads into a production endpoint.

**Key points**
- Batch at the database or downstream API boundary; fewer Java method calls are not the goal.
- Bound both individual lists and total operation cost.
- Check GraphQL errors even when the HTTP response indicates success.
- Authorize the records and fields a resolver can access, including inside batches.

## What GraphQL Is NOT

```mermaid
flowchart TD
    Query["GraphQL operation"] --> Shape["Response shape"]
    Resolver["Resolver"] --> Read["Storage reads"]
    Service["Application service"] --> Rules["Access and writes"]
```
1. **GraphQL operation** selects the **Response shape** using the schema’s fields and types.
2. **Resolver** decides which **Storage reads** are necessary to supply those fields. One HTTP operation may cause more than one read.
3. **Application service** owns **Access and writes**, including authorization and transactional decisions. The operation cannot override those rules.

### Not a Database Query Language

The client can select `customer.name`, but it cannot name a database table, choose a join, or ask for `customerId`, which is absent from the schema. Your Java code decides whether `customer` comes from memory, SQL, or another service. If you want a narrower SQL projection, meaning fewer columns in the database result, implement it deliberately. Don’t assume a selection set rewrites repository queries.

### Not a Transaction Boundary

GraphQL runs top-level mutation fields serially within one operation. Serial means one after the other; it does not mean all or nothing. If a client submits separate `packOrder` and `createShipment` mutations in one operation, the first can commit even if the second fails. Expose one business operation when both writes must succeed together, and put the transaction on the application service method that performs them.

### Not a Replacement for Every REST Endpoint

If all callers need the same stable representation, a REST endpoint may be simpler to build, cache, and operate. A fixed `GET` representation can often use ordinary HTTP caching policies keyed by the URL. A GraphQL `POST` to `/graphql` does not automatically get equivalent shared caching: the operation, variables, and caller’s access can all change the result. The added execution layer earns its place when clients genuinely need different selections from the same domain.

**Key points**
- A GraphQL schema is a public API contract, not a database schema.
- Serial mutation execution does not provide atomicity.
- Prefer the simpler interface when clients do not need flexible selections.

## Putting It All Together

The fulfillment team now has one contract for two screens. The list reads order IDs and statuses. The detail screen can include the customer’s name without sending a second HTTP request. If the list adds names later, it can reuse the same nested field without introducing a database read per row.

```mermaid
flowchart TD
    Screen["Fulfillment screen"] --> Pick{"Which screen?"}
    Pick -->|List| List["Query.orders: select id and status"]
    Pick -->|Detail| Detail["Query.order: select status and customer name"]
    List --> Fields["Resolve selected fields of returned orders"]
    Detail --> Fields
    Fields --> Selected{"customer selected?"}
    Selected -->|No| Reply["GraphQL response"]
    Selected -->|Yes| Batch["Load customers for parent orders in this batch"]
    Batch --> Reply
```
1. The list selects `id` and `status` from `Query.orders`. The detail selects `status` and `customer { name }` from `Query.order`, without selecting `id`.
2. Both root fields expose the same `Order` fields, though one returns a list and the other returns one order or `null`.
3. For each returned order, GraphQL resolves only the selected fields. The list shown here does not fetch customers.
4. The detail invokes the customer field fetcher when an order exists. If the list later selects `customer`, it uses the same batch mapping. A missing customer becomes `null` without removing the order.

Before replacing the fixture with a database, record the behavior you expect. A status-only list should not look up customers. A bounded list with customer names should use a set lookup for the batch. A missing customer should preserve the order, and an invalid selection should never reach the catalog. When you switch storage, verify those first two cases at the database boundary. A response can be correct while its query count has quietly grown from two to fifty-one.

The design is worth keeping when those guarantees hold under concurrent requests. If all screens converge on a single shape, reevaluate whether GraphQL still pays for the additional execution, testing, and monitoring. The goal is to let clients choose what they need without letting them accidentally choose how much work the server does.

**Key points**
- Start with real screen selections and make their nullability explicit.
- Verify both the response shape and the work spent producing it.
- Keep client flexibility inside server-owned cost, access, and transaction boundaries.
