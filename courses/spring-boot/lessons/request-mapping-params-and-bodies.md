# Request Mapping, Params, and Bodies

Your warehouse API needs three operations. A picker asks for order `42`, a dashboard lists the first `10` orders, and a checkout service submits a new order. All three calls arrive over HTTP, but the information each call needs belongs in a different place.

The first version accepts every call at `/orders`. It reads values from the raw request and guesses which operation the caller intended. A missing order number might mean “list orders,” or it might mean the picker sent a broken request. The server has no reliable way to tell.

Give the calls different shapes. `GET /orders/42` names one order. `GET /orders?limit=10` asks for a smaller list; `?limit=10` is the query string, the part after `?`. `POST /orders` sends the new order as JSON in the request body, the content separate from the request URL and headers.

Now Spring can choose what code to run before your code touches an order. It can also reject `limit=ten` before the dashboard call reaches your order store. Your code gets to decide what Spring cannot: whether order `42` exists and whether a limit of `1000` is acceptable.

**Request mapping is Spring MVC’s process of selecting a controller method from an HTTP request; argument binding supplies that method with typed values from the request.**

## Choose Where Each Value Belongs

A controller is a Java class that handles web requests. Spring MVC is the servlet-based web framework that calls it. A servlet is a server-side component that receives HTTP requests from a container such as Tomcat. In this lesson, a route is the combination of conditions that selects a controller method, including an HTTP method such as `GET` and a URL path such as `/orders/42`.

```mermaid
flowchart TD
    R["Incoming request"]
    G["GET /orders/42"]
    L["GET /orders?limit=10"]
    P["POST /orders"]
    I["Path variable: id"]
    Q["Query parameter: limit"]
    B["JSON body: new order"]
    R --> G
    R --> L
    R --> P
    G --> I
    L --> Q
    P --> B
```

1. **Incoming request** supplies an HTTP method, path, and any accompanying query string, headers, or body. The diagram shows three alternative requests, not three stages of one request.
2. **GET /orders/42** matches a route declared as `/orders/{id}`. The **Path variable: id** comes from the segment matched by `{id}` and identifies the order to read.
3. **GET /orders?limit=10** matches the collection path `/orders`. The **Query parameter: limit** asks the server to return up to ten orders without changing which collection the URL names.
4. **POST /orders** matches the same collection path with a different HTTP method. The **JSON body: new order** supplies the data needed to create an order.

Put an identifier in the path when it answers *which resource?* Put an option in a query parameter when it answers *which view of that resource?* Put a structured submission in the body when it answers *what data am I sending?* That makes each call understandable before anyone opens the controller.

On a controller class, `@RequestMapping("/orders")` supplies the shared path. On a method, `@GetMapping("/{id}")` adds an HTTP method and a path suffix. `@GetMapping` with no path uses the shared path as-is. `@PostMapping` does the same for `POST`. Use the method-specific annotations when an endpoint handles one HTTP method.

`@PathVariable("id")` and `@RequestParam("limit")` do not select the route. They say where to get argument values *after* Spring selects it. For example, `/orders?limit=ten` still matches the list method. It fails later, when Spring tries to turn `ten` into an integer. If you deliberately want the presence of a query parameter to select a handler, that is a separate route condition: `@GetMapping(params = "limit")`.

A header is a named piece of HTTP metadata. `Content-Type` describes the body the caller sent; `Accept` says which response media types the caller can handle. A media type identifies a representation such as `application/json`. Spring can use those headers as route conditions: `consumes` checks the request representation, and `produces` describes the response representations a method offers. Neither checks whether the order itself is valid.

**Key points**
- Use the path to identify a resource, the query string to tune a read, and the body to submit structured data.
- A route selects a method; argument annotations tell Spring how to call it.
- `Content-Type` describes the request body; `Accept` describes what the caller can read.

## Build the Three Order Endpoints

Use `spring-boot-starter-webmvc` in the Boot application. The example keeps orders in memory so you can run it without a database and see which problems belong to HTTP. Put each public type in its own file under `src/main/java/com/example/orders/`.

```mermaid
flowchart LR
    C["OrdersController"]
    F["Find one"]
    L["List newest first"]
    N["Create one"]
    S["OrderStore"]
    C --> F
    C --> L
    C --> N
    F --> S
    L --> S
    N --> S
```

1. **OrdersController** owns the HTTP contract and delegates storage work through three methods.
2. **Find one** asks **OrderStore** for a single ID. The controller returns the order if found or returns `404 Not Found`.
3. **List newest first** checks the requested limit, then asks **OrderStore** for at most that many orders in descending ID order.
4. **Create one** checks the submitted values, then asks **OrderStore** to assign an ID and save the order. The controller returns `201 Created` with the URL of the new resource.

The application entry point starts Boot. `@SpringBootApplication` enables component scanning: Spring searches this package and its subpackages for classes it should manage. A Spring-managed object is called a *bean*. Here, Spring creates the store bean and passes it to the controller constructor.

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

Keep the input type separate from the output type. `CreateOrderRequest` is the shape the client may submit. `Order` is the shape the server returns, including the ID it assigned. Java records give both types named components without mutable fields or setters.

```java
package com.example.orders;

public record CreateOrderRequest(String sku, int quantity) {
}
```

```java
package com.example.orders;

public record Order(long id, String sku, int quantity) {
}
```

The sample store starts with order `42`. `ConcurrentSkipListMap` is a thread-safe map that keeps keys sorted; its descending view lets a list call start at the highest ID without sorting the entire collection for every request. `AtomicLong` assigns distinct IDs across concurrent create calls. This is enough for a demonstration; the store loses its contents on restart, and a list read is not a snapshot while writes are in progress.

```java
package com.example.orders;

import java.util.List;
import java.util.Optional;
import java.util.concurrent.ConcurrentSkipListMap;
import java.util.concurrent.atomic.AtomicLong;

import org.springframework.stereotype.Component;

@Component
public class OrderStore {

    private final AtomicLong lastId = new AtomicLong(42);
    private final ConcurrentSkipListMap<Long, Order> orders =
            new ConcurrentSkipListMap<>();

    public OrderStore() {
        orders.put(42L, new Order(42L, "PEN-BLUE", 2));
    }

    public Optional<Order> find(long id) {
        return Optional.ofNullable(orders.get(id));
    }

    public List<Order> list(int limit) {
        return orders.descendingMap().values().stream()
                .limit(limit)
                .toList();
    }

    public Order create(CreateOrderRequest request) {
        long id = lastId.incrementAndGet();
        Order order = new Order(id, request.sku(), request.quantity());
        orders.put(id, order);
        return order;
    }
}
```

`@RestController` applies `@ResponseBody` by default, so a plain `String` return value is written to the response body rather than interpreted as a view name. Special return types such as `ModelAndView` still have their own handling. `ResponseEntity` lets a method specify the status, headers, and body together. The controller uses `ResponseStatusException` for two small input checks; a later lesson can give those failures a consistent response body.

```java
package com.example.orders;

import java.net.URI;
import java.util.List;

import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping(path = "/orders", produces = MediaType.APPLICATION_JSON_VALUE)
public class OrdersController {

    private final OrderStore orders;

    public OrdersController(OrderStore orders) {
        this.orders = orders;
    }

    @GetMapping("/{id}")
    public ResponseEntity<Order> find(@PathVariable("id") long id) {
        return ResponseEntity.of(orders.find(id));
    }

    @GetMapping
    public List<Order> list(
            @RequestParam(name = "limit", defaultValue = "10") int limit) {
        if (limit < 1 || limit > 100) { // Bound the work of a list request.
            throw new ResponseStatusException(
                    HttpStatus.BAD_REQUEST, "limit must be between 1 and 100");
        }
        return orders.list(limit);
    }

    @PostMapping(consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<Order> create(@RequestBody CreateOrderRequest request) {
        if (request.sku() == null || request.sku().isBlank()
                || request.quantity() < 1) {
            throw new ResponseStatusException(
                    HttpStatus.BAD_REQUEST, "sku and positive quantity are required");
        }

        Order order = orders.create(request);
        return ResponseEntity.created(URI.create("/orders/" + order.id()))
                .body(order);
    }
}
```

`@RequestParam` is required by default. A `defaultValue` makes it optional and supplies the fallback when the parameter is absent or empty. Both `/orders` and `/orders?limit=` therefore use `10`; `/orders?limit=ten` does not. The default is not a recovery value for malformed input. Explicit names on `@PathVariable` and `@RequestParam` also make the wire names independent of Java parameter-name metadata.

Start the app on the default port, `8080`, with `mvn spring-boot:run` from a Boot Maven project. Send these requests from a second terminal. `curl -i` prints the response headers as well as the body, so you can see both the status and the `Location` header.

```bash
curl -i 'http://localhost:8080/orders/42'
curl -i 'http://localhost:8080/orders?limit=1'
curl -i 'http://localhost:8080/orders' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json' \
  --data '{"sku":"NOTEBOOK-A5","quantity":3}'
```

Both reads return `200 OK`. On a fresh instance, the first successful create returns `201 Created` and `Location: /orders/43`. That relative URL names the new resource on the same server. Follow it with a `GET` to see the stored order. If you repeat the create request, the example creates another order; the request body is not a deduplication key.

**Key points**
- Declare the source and wire name of each input explicitly.
- Use separate input and output types so the caller cannot assign server-owned values through the create contract.
- Return `201 Created` with `Location` when a create call has a resource URL.

## Under the Hood

Follow `POST /orders` from `@PostMapping` to the `201` response. There are two distinct phases. At application startup, Spring records which controller methods exist and what requests they match. On each request, Spring consults that registration, resolves arguments, calls the method, and writes the response.

### Startup: Read the Annotations and Register the Routes

`RequestMappingHandlerMapping` is the Spring MVC component that discovers annotated controller methods. During initialization it inspects candidate Spring beans. It recognizes `OrdersController` as a controller, reads the mapping on its type and the mapping on each handler method, and combines the conditions. The result for `create` is a `RequestMappingInfo` describing `POST`, `/orders`, JSON input, and JSON output.

Spring registers each `RequestMappingInfo` against a `HandlerMethod`, which describes the target controller bean and Java method. The mapping registry keeps lookup structures, including an index for direct paths such as `/orders`. A request to `/orders/42` has no direct entry in this example, so Spring also checks registered path patterns. MVC uses parsed `PathPattern` objects for that matching, rather than reading controller annotations and parsing the pattern afresh on every call.

An identical mapping registered for two different handler methods is an error during registration. Distinct mappings can overlap, however. A literal `/orders/latest` is more specific than `/orders/{id}` when both otherwise match. By contrast, `/orders/{id}` and `/orders/{sku}` do not become distinguishable just because their variable names differ. For a non-preflight request, distinct registrations tied for best match cause an ambiguity error at request time. CORS preflight requests use a separate matching branch.

### Request Time: Match, Bind, Invoke, Write

`DispatcherServlet` is the servlet that coordinates Spring MVC's request handling. It asks a handler mapping to find the method, then uses a handler adapter to invoke it. `RequestMappingHandlerAdapter` is the adapter for these annotated methods. The diagram begins after Tomcat has handed the request to the servlet; **Codec** represents the JSON message converter on both the read and write paths.

```mermaid
sequenceDiagram
    participant MVC as MVC
    participant Routes as Routes
    participant Adapter as Adapter
    participant Codec as Codec
    participant Orders as Orders
    MVC->>Routes: Find POST /orders
    Routes-->>MVC: Selected handler
    MVC->>Adapter: Handle request
    Adapter->>Codec: Read JSON body
    Codec-->>Adapter: CreateOrderRequest
    Adapter->>Orders: Call create
    Orders-->>Adapter: ResponseEntity
    Adapter->>Codec: Write Order JSON
    Codec-->>Adapter: Body written
    Adapter-->>MVC: Request handled
```

1. **MVC** is `DispatcherServlet`. It asks **Routes**, `RequestMappingHandlerMapping`, to find a handler for the request. **Routes** checks the path, method, and media conditions, then returns the selected handler in a `HandlerExecutionChain`, which can also carry interceptors that run around the handler.
2. **MVC** hands the request and selected handler to **Adapter**, `RequestMappingHandlerAdapter`. The adapter prepares to invoke the Java method and determines how to supply its parameters.
3. **Adapter** has the body argument resolved by `RequestResponseBodyMethodProcessor`. That resolver selects **Codec**, a Jackson-backed `HttpMessageConverter` for this JSON request. **Codec** reads the body and returns a `CreateOrderRequest`. The call to **Orders** has not happened yet.
4. **Adapter** invokes `create` on **Orders**, the `OrdersController` bean. **Orders** checks the values and saves the order through `OrderStore`, then returns a `ResponseEntity` containing the status, the `Location` header, and the new `Order`.
5. **Adapter** processes the return value through `HttpEntityMethodProcessor`, which applies the status and headers and uses **Codec** to write the `Order` as JSON. **Codec** writes to the response; it does not choose the `201` status.
6. **Adapter** returns control to **MVC** with the response handled. There is no HTML view to render.

Argument resolvers are components that know how to get one kind of method parameter from a request. The adapter uses a `HandlerMethodArgumentResolverComposite` to choose and cache a resolver for each method parameter. It caches *which resolver to use*, not the resolved value. A different body or query string is read for every request.

On a `GET`, `PathVariableMethodArgumentResolver` reads the variables that the mapping step extracted from the path. `RequestParamMethodArgumentResolver` reads a named request parameter from the servlet request. For both, Spring uses a `WebDataBinder` and its conversion support to turn a string such as `"42"` into the declared type. It does not use Jackson to convert these arguments. Jackson handles the JSON representation in the body; that is a different job.

For the create call, `RequestResponseBodyMethodProcessor` hands the body stream to the selected converter. The Jackson 3 converter, `JacksonJsonHttpMessageConverter`, maps JSON fields to the record components. A malformed JSON document fails at this step. A well-formed JSON document with `quantity` set to `0` can produce a perfectly usable Java object; the controller then rejects it on application grounds. Keeping these stages separate tells you where to look when a request returns `400`.

All the code in this example is synchronous. The servlet container assigns a request-processing thread; route lookup, argument resolution, the controller call, and response writing proceed on that thread. In this example the controller and store are singleton beans, so multiple requests can call the same instances at once. Keep request values in local variables and parameters, not in fields on the controller.

### See It Yourself

Set these levels in `src/main/resources/application.yml`, then restart the application.

```yaml
logging:
  level:
    org.springframework.web.servlet.DispatcherServlet: DEBUG
    org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping: TRACE
```

Inspect the mapping log at startup. Then put breakpoints in `RequestMappingInfoHandlerMapping.getHandlerInternal` (inherited by `RequestMappingHandlerMapping`), `RequestResponseBodyMethodProcessor.resolveArgument`, and `OrdersController.create`. Submit valid JSON and follow the route lookup, argument resolution, and controller in order. Next send the same request with a truncated body such as `{"sku":`. The route still matches and body resolution starts, but the controller breakpoint is not reached. Keep these log levels for local diagnosis rather than enabling them indiscriminately in production.

**Key points**
- Spring builds a route registry at startup and supplies fresh argument values for every request.
- Path and query arguments use string conversion; JSON bodies use a message converter.
- When binding fails, Spring can produce an error response without invoking the controller.

## Make Failures Predictable in Production

Start with the boundary that rejected the request. A `404` caused by an unknown path and a `404` caused by a missing order have the same status but require different fixes. For the former, inspect the caller's URL and registered routes. For the latter, inspect the ID and store. A controller breakpoint is useful precisely because one of those requests reaches it and the other does not.

```mermaid
flowchart TD
    R["Request"]
    M{"Route matches?"}
    F["Routing failure"]
    B{"Arguments readable?"}
    A["400 Bad Request"]
    C["Controller runs"]
    D["Application outcome"]
    R --> M
    M -->|No| F
    M -->|Yes| B
    B -->|No| A
    B -->|Yes| C
    C --> D
```

1. **Request** enters Spring MVC, which answers **Route matches?** by comparing the request with the registered route conditions.
2. **No** leads to **Routing failure**. No known path can mean `404`; a known path with an unsupported HTTP method can mean `405 Method Not Allowed`; a media mismatch can mean `415 Unsupported Media Type` for the input or `406 Not Acceptable` for the requested response.
3. **Yes** leads to **Arguments readable?**. A selected route is not proof that the path variable parses, the query parameter converts, or the JSON body can be read.
4. **No** leads to **400 Bad Request** for binding failures such as the malformed JSON and integer examples here. No controller code runs for those requests.
5. **Yes** leads to **Controller runs**, then **Application outcome**. The example can still return `400` for `limit=101`, `404` for a nonexistent order, or a successful response. The request matched and bound in all three cases.

Try one failure from each stage. The explicit `consumes` and `produces` conditions make the last two failures attributable to route selection in this example.

```bash
curl -i 'http://localhost:8080/orders/999'           # 404: no such order
curl -i 'http://localhost:8080/orders/abc'           # 400: id is not a long
curl -i 'http://localhost:8080/orders?limit=ten'      # 400: limit is not an int
curl -i 'http://localhost:8080/orders?limit=101'      # 400: limit exceeds the cap
curl -i -X DELETE 'http://localhost:8080/orders/42'   # 405: no DELETE route
curl -i 'http://localhost:8080/orders' \
  -H 'Content-Type: text/plain' --data 'one order'   # 415: wrong request type
curl -i 'http://localhost:8080/orders/42' \
  -H 'Accept: application/xml'                      # 406: only JSON offered
```

### Cap the Work, Not Just the Default

A default applies only when the caller does not supply a usable value by omission or leaves the value empty. It does not cap a caller-supplied number. Here is a controller that compiles but does not bound the size of a list request. It uses a separate path so you can compare it without colliding with the real controller. Do not ship it.

```java
package com.example.orders;

import java.util.List;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class UnboundedOrdersController {

    private final OrderStore orders;

    public UnboundedOrdersController(OrderStore orders) {
        this.orders = orders;
    }

    @GetMapping("/examples/unbounded-orders")
    public List<Order> list(
            @RequestParam(name = "limit", defaultValue = "10") int limit) {
        return orders.list(limit); // Wrong: a parsed integer is not a safe limit.
    }
}
```

A caller can request `1000000`. In a large store, that means collecting and serializing far more rows than the default suggests. Even with few rows, `-1` reaches `Stream.limit` and triggers an exception instead of producing the client's expected `400`. The right version, `OrdersController.list`, enforces `1` through `100` before calling the store. When you replace the in-memory store with a database, apply the bound in the query, not after fetching all the rows. Rejecting a bad value makes the contract visible; clamping it is also possible, but it must be a documented behavior.

Body size is a separate limit. The check on `quantity` happens *after* JSON decoding; it cannot stop a caller from sending a huge JSON string. Configure request-size limits at the ingress, the component that first accepts traffic for the service, and test them with a real JSON request. A setting for multipart file uploads is not a general JSON limit. Under concurrent load, reading large bodies consumes request-processing time, and creating large objects and responses consumes memory even if later business checks reject some of them.

### Do Not Put a Read Filter in a GET Body

The wrong request below actually sends a JSON body with `GET`; `-X GET` overrides the method `curl` would normally choose for `--data`. The right request uses the query parameter the controller declared.

```bash
# Wrong: the list endpoint does not read a body.
curl -i -X GET 'http://localhost:8080/orders' \
  -H 'Content-Type: application/json' --data '{"limit":1}'

# Right: the list endpoint binds limit from the query string.
curl -i 'http://localhost:8080/orders?limit=1'
```

Even if the first body arrives intact, `OrdersController.list` does not read it. The limit is `10`, because the query parameter is absent. On a fresh store with only one order, both responses may look identical; create a few orders before comparing. More generally, clients and intermediaries are not required to assign useful semantics to a `GET` body. Use query parameters for ordinary read options. If a search really needs a large structured submission, design a separate `POST` search endpoint and make that different contract explicit.

**Key points**
- A matching route does not guarantee successful binding, and successful binding does not guarantee valid input.
- Bound how much work one request may trigger; the list default fills in an absent or empty `limit` but does not cap a supplied number.
- Exercise error requests over HTTP so you know which stage rejects them.

## What Request Mapping Is NOT

```mermaid
flowchart LR
    R["Route match"]
    A["Typed arguments"]
    C["Controller decision"]
    O["Response"]
    R --> A
    A --> C
    C --> O
```

1. **Route match** answers which method should handle the request. It says nothing about whether the requested order exists.
2. **Typed arguments** arrive after Spring reads the declared sources and converts their values. They are usable Java values, not automatically valid business inputs.
3. **Controller decision** uses those values to apply application rules and call other code. This example decides whether it can find, list, or create an order.
4. **Response** expresses the outcome. The matched method can succeed or fail, and a request rejected before invocation can also receive an error response.

### Not Business Validation

`@RequestBody` means “read this argument from the body,” not “ensure this order can be placed.” Converting a number to an `int` cannot tell Spring that the quantity must be positive. The explicit checks in `create` and `list` establish those rules. If the sample later adds a rule about stock levels, that rule belongs in the code that places the order, not in a narrower URL pattern.

### Not a Lookup or a Permission Check

`@PathVariable("id") long id` gives you a number. It neither loads order `42` nor proves the caller may read it. `orders.find(id)` handles lookup in this sample, and the sample has no access control. In a real order API, check that the caller is allowed to act on the specific order before exposing or changing it. Renaming the path or making IDs harder to guess does not replace that check.

### Not a General-Purpose Data Merger

`@RequestParam` reads servlet request parameters. These can include query values and, for applicable requests, form fields submitted as `application/x-www-form-urlencoded`. It does not search a JSON body. Sending `POST /orders?sku=PEN-BLUE&quantity=3` without a JSON body therefore does not satisfy `create`; adding `Content-Type: application/json` would describe the missing body, not manufacture one. Declare a clear source for each value rather than accepting several competing sources.

**Key points**
- Parsing answers whether input can become a Java value; validation answers whether that value is allowed.
- An ID identifies a resource but grants no access to it.
- Query parameters, form fields, and JSON fields are not interchangeable.

## Putting It All Together

Write the HTTP contract before the Java signature. For each operation, answer four questions: What resource does the path name? What action does the HTTP method express? Where does each input belong? What response tells the caller what happened? Those answers should be easy to see in the annotations and easy to verify with a request.

```mermaid
flowchart TD
    I["Name one order"]
    L["Tune the order list"]
    N["Submit a new order"]
    G["GET /orders/42"]
    Q["GET /orders?limit=10"]
    P["POST /orders with JSON"]
    F["200 with order or 404"]
    S["200 with bounded list"]
    C["201 with Location"]
    I --> G
    L --> Q
    N --> P
    G --> F
    Q --> S
    P --> C
```

1. **Name one order** becomes **GET /orders/42**. The controller binds `42` from the path, looks it up, and returns **200 with order or 404** depending on whether it exists.
2. **Tune the order list** becomes **GET /orders?limit=10**. The controller binds the query parameter, checks the bound, and returns **200 with bounded list**. An empty collection is still a successful list response.
3. **Submit a new order** becomes **POST /orders with JSON**. Spring reads the input record; the controller checks it, stores the order, and returns **201 with Location**. A client can use that header to read the resource without guessing its ID.

For the create contract, verify both halves in one run: submit an order, copy the `Location` header from the response, and issue a `GET` to that path. On a fresh instance, the commands are:

```bash
curl -i 'http://localhost:8080/orders' \
  -H 'Content-Type: application/json' \
  --data '{"sku":"NOTEBOOK-A5","quantity":3}'

curl -i 'http://localhost:8080/orders/43'  # Use the actual Location if it differs.
```

When a call fails, ask in order: Did Spring select the method? Did it bind the arguments? Did the controller accept those values? That order keeps you from debugging storage for a bad `Content-Type`, or changing a URL pattern because an order is missing. It also gives the client a clearer contract: a wrong path, malformed input, and a missing resource are different problems, even when two of them happen to share an HTTP status.

**Key points**
- Design the method, path, input sources, and response as one HTTP contract.
- Verify the create-and-read flow as well as failures before and after controller invocation.
- Diagnose in order: route selection, argument binding, then the application decision.
