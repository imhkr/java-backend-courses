# OpenFeign

At checkout, `order-service` needs to answer one question: can it reserve two units of `SKU-42`? The inventory team owns the stock count. Before order-service can make that decision, it needs to ask `inventory-service` what it currently has.

The first implementation builds the request by hand at the checkout call site. It joins a base address with a path, inserts the SKU, converts the response into a Java object, and handles a missing item. A second caller copies the same code. When the inventory team changes a path, one caller gets fixed and the other still sends requests to the old address.

Move the request description into one Java interface and the two callers no longer need to know how to build the URL. They can ask for `inventoryClient.findItem("SKU-42")` and leave the HTTP details to a client that implements the interface.

The call is shorter, but it has not become local. If inventory-service takes too long to answer, the checkout operation still waits. The interface makes the contract easier to read; it does not make the network more reliable.

**Spring Cloud OpenFeign turns an annotated Java interface into a client whose method calls build HTTP requests and wait for responses.**

## Start With the HTTP Contract

An HTTP contract is the agreement between caller and server: which operation to request, where to send it, and how to interpret the answer. In this lesson, `order-service` is the caller and `inventory-service` is the server. The operation is a lookup, not a reservation. A successful lookup does not set stock aside.

The agreement is `GET /inventory/{sku}`, where `{sku}` is a placeholder in the request path. For `SKU-42`, the server returns status `200` and a JSON object with `sku` and `available`. Status `404` means the SKU is unknown. An existing SKU with `available` equal to zero still returns `200`. Decide that distinction at the boundary so that callers do not have to guess what zero or an empty result means.

```mermaid
flowchart LR
    O["order-service"] -->|"GET /inventory/SKU-42"| I["inventory-service"]
    I -->|"Known SKU"| K["200 with stock count"]
    I -->|"Unknown SKU"| M["404 with no item"]
```

1. `order-service` sends `GET /inventory/SKU-42` when it needs the current stock count.
2. `inventory-service` checks whether it knows `SKU-42`. It owns the meaning of the answer.
3. For a `Known SKU`, `200 with stock count` returns the current count, including zero when the item is out of stock.
4. For an `Unknown SKU`, `404 with no item` means the server has no record for that SKU. It does not mean the count is zero.

OpenFeign is a declarative HTTP client: you state what request a method represents rather than writing each step that sends it. Spring Cloud connects Feign to Spring conventions, so the same `@GetMapping` annotation used on a server can describe the request on a client. The roles are different: the server annotation maps an incoming request to a method body; the client annotation describes an outgoing request for a method without a body.

The example uses a direct URL first. A direct URL supplies the host and port in configuration, rather than asking a service registry for a server instance. This gives you one address to verify while learning how Feign works. You can move to name-based routing later without changing the request method or response type.

Choose OpenFeign when you have a Spring Cloud application that already uses it or you want to understand and maintain that style of client. Spring Cloud OpenFeign is feature-complete, so for a new service, evaluate Spring HTTP interfaces before settling on Feign. The same HTTP contract is worth writing down whichever client you choose.

**Key points**
- Define the method, path, response body, and error meanings before writing the client.
- An existing SKU with zero stock is not an unknown SKU.
- A stock lookup informs a decision; it does not reserve inventory.

## Build the Inventory Client

Use two Spring Boot applications. In both Maven builds, use `spring-boot-starter-parent` at `4.2.0`, set `java.version` to `25`, and add `spring-boot-starter-webmvc` for the HTTP endpoints. In order-service, add the following sections to `pom.xml`. A bill of materials, or BOM, manages compatible dependency versions; importing it does not put Feign on the classpath. The OpenFeign starter is the dependency that does that.

```xml
<dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>org.springframework.cloud</groupId>
            <artifactId>spring-cloud-dependencies</artifactId>
            <version>2026.0.0</version>
            <type>pom</type>
            <scope>import</scope>
        </dependency>
    </dependencies>
</dependencyManagement>

<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.cloud</groupId>
        <artifactId>spring-cloud-starter-openfeign</artifactId>
    </dependency>
</dependencies>
```

A record is a Java type that declares its data in its header. Order-service uses the `InventoryItem` record to represent the response fields it understands. Save it in its own `InventoryItem.java` file.

```java
package com.example.orders;

public record InventoryItem(String sku, int available) {
}
```

The Feign client is an interface. `@FeignClient` identifies it as a client Spring Cloud should create. The `name` gives it a logical identity, while `url` tells this example where to send requests. The explicit `@PathVariable("sku")` binds the Java argument to the path placeholder without depending on the compiled parameter name.

```java
package com.example.orders;

import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;

@FeignClient(name = "inventory", url = "${inventory.base-url}")
public interface InventoryClient {

    @GetMapping("/inventory/{sku}")
    InventoryItem findItem(@PathVariable("sku") String sku);
}
```

Register the interface explicitly with `@EnableFeignClients`. Listing the client makes the dependency visible from the entry point, and it avoids relying on a package scan to find Feign interfaces in a larger project. This is separate from Boot’s scan for application components such as services and controllers.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.openfeign.EnableFeignClients;

@SpringBootApplication
@EnableFeignClients(clients = InventoryClient.class)
public class OrderApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }
}
```

A controller accepts the incoming HTTP request and turns the result into an HTTP response. A service owns the checkout decision. Keep the stock comparison in `StockCheckService`; its constructor takes the interface, not a Feign implementation. It lets downstream failures reach the HTTP boundary instead of pretending they are stock decisions.

```java
package com.example.orders;

import org.springframework.stereotype.Service;

@Service
public class StockCheckService {

    private final InventoryClient inventoryClient;

    public StockCheckService(InventoryClient inventoryClient) {
        this.inventoryClient = inventoryClient;
    }

    public boolean hasEnough(String sku, int quantity) {
        InventoryItem stock = inventoryClient.findItem(sku);
        return stock.available() >= quantity;
    }
}
```

Set the URL and timeouts in order-service’s `application.yml`. A connect timeout limits the wait to establish a connection, and a read timeout limits how long the transport waits for response data while reading. These example values are in milliseconds. Neither is a deadline for the whole checkout request.

```yaml
spring:
  application:
    name: order-service
  cloud:
    openfeign:
      client:
        config:
          inventory:
            connectTimeout: 300
            readTimeout: 800

server:
  port: 8080

inventory:
  base-url: "http://localhost:8081"
```

```mermaid
flowchart LR
    B["OrderApplication"] -->|"Registers"| F["InventoryClient"]
    Y["application.yml"] -->|"Address and timeouts"| F
    S["StockCheckService"] -->|"Calls findItem"| F
    F -->|"GET request"| I["inventory-service"]
    I -->|"JSON response"| F
    F -->|"InventoryItem"| S
```

1. `OrderApplication` enables Feign registration for `InventoryClient`, which makes the interface available for injection.
2. `application.yml` gives `InventoryClient` its address and timeouts. The key `inventory` under `config` matches the client name.
3. `StockCheckService` calls `findItem` on `InventoryClient` with the SKU from the checkout request.
4. `InventoryClient` sends a `GET request` to `inventory-service` at the configured address.
5. On a successful lookup, `inventory-service` sends a `JSON response` with the SKU and current count.
6. `InventoryClient` returns an `InventoryItem` to `StockCheckService`, which compares the count with the requested quantity.

**Key points**
- Import the Spring Cloud BOM and add the OpenFeign starter to the caller.
- Register the Feign interface with `@EnableFeignClients` before injecting it.
- Keep HTTP request details on the client interface and business decisions in the service.

## Under the Hood

The object Spring injects is a proxy: an object that implements `InventoryClient` and intercepts its method calls. Feign uses a JDK dynamic proxy, so the JVM supplies the class implementing the interface. An invocation handler, the object that receives calls on that proxy, decides how to execute each method.

### What Spring Builds at Startup

`@EnableFeignClients` imports `FeignClientsRegistrar`. For the explicitly listed `InventoryClient`, the registrar reads the `@FeignClient` declaration and registers a bean definition, which is Spring’s recipe for creating an object. In the standard eager registration mode, it resolves the `${inventory.base-url}` placeholder while registering the client. A missing placeholder is a configuration error, not an inventory lookup that returns `404`.

The bean definition uses `FeignClientFactoryBean`. A Spring `FactoryBean` supplies the object that gets injected, which here is the proxy, not the factory itself. When Spring needs the client for the `StockCheckService` constructor, the factory assembles the client. It obtains client-specific components from `FeignClientFactory`, which manages separate configuration contexts for named Feign clients. Those contexts let you tune one downstream client without assuming that every remote service needs the same settings.

A Feign contract is the component that interprets the annotations on the Java interface. `SpringMvcContract` reads `@GetMapping` and `@PathVariable`. It turns them into method metadata: the verb, the path template, and the argument binding. Feign builds a dispatch map that associates each Java `Method` with the method handler that knows how to execute it. The map and method metadata are reused; Spring does not rediscover the annotations on every request.

The factory supplies a Feign target, an object that identifies the interface and its destination. In the direct URL example, the target supplies the base address. It does not resolve a service registry entry. Creating the client does not send a test request to `inventory-service`, so order-service can start even when inventory-service is down.

### What One Call Does

An encoder turns Java input into an outgoing body when an operation needs one. This `GET` has no body, so the relevant conversion is argument binding: `SKU-42` goes into the request path. A decoder does the reverse for a successful response, converting its bytes into the Java return type.

```mermaid
sequenceDiagram
    participant S as StockCheckService
    participant H as Feign handler
    participant C as HTTP client
    participant I as inventory-service
    participant D as Decoder
    S->>H: findItem SKU-42
    H->>C: Execute GET request
    C->>I: GET /inventory/SKU-42
    I-->>C: 200 and JSON
    C-->>H: HTTP response
    H->>D: Decode as InventoryItem
    D-->>H: InventoryItem
    H-->>S: InventoryItem
```

1. `StockCheckService` calls `findItem SKU-42` on the proxy. The `Feign handler` receives the Java method and argument and looks up the method handler in the dispatch map.
2. The `Feign handler` uses the method metadata to build a fresh request from the template, expands the SKU, and applies the target URL. It asks the `HTTP client` to `Execute GET request`.
3. The `HTTP client` sends `GET /inventory/SKU-42` to `inventory-service`. Feign’s `Client` interface is the handoff to the HTTP transport, the component that manages the actual connection.
4. `inventory-service` looks up the SKU and returns `200 and JSON` for a match.
5. The `HTTP client` gives the `HTTP response` back to the `Feign handler`. At this point it is still an HTTP response, not an `InventoryItem`.
6. The `Feign handler` asks the `Decoder` to `Decode as InventoryItem`, using the return type recorded for `findItem`.
7. The `Decoder` returns an `InventoryItem` to the `Feign handler`. Spring Cloud’s `SpringDecoder` uses Spring’s HTTP message converters to read the JSON into the record.
8. The `Feign handler` returns the `InventoryItem` to `StockCheckService`, which can now compare `available` with the requested quantity.

The request template is new for each invocation so concurrent calls do not write their SKUs into shared request state. The method metadata and proxy can be reused across requests. The transport may reuse a connection, depending on its implementation and configuration. Unlike the proxy, a connection is not something the application needs to establish merely to build the bean.

This is a synchronous call: the thread executing `StockCheckService` waits for the result before continuing. In the MVC example, it is the thread handling the incoming order request. Feign does not move the work to another application thread just because the method is on an interface. Slow downstream responses can therefore keep many incoming requests in flight at the same time.

The normal decoder is only one response path. By default, a `404` or `503` goes to an error decoder, which maps an HTTP error response to an exception. An I/O failure, such as a read timeout, is different: the transport fails to deliver a usable response. Feign can represent that failure as a `RetryableException`, but that name does not guarantee a retry. Spring Cloud OpenFeign’s default `Retryer.NEVER_RETRY` does not reattempt the call.

### See It Yourself

Add the following fragment to order-service’s `application.yml`, merging `loggerLevel` into the existing `inventory` settings. Feign’s logger uses the fully qualified client interface name. Set that category to `DEBUG` and the client’s logging level to `BASIC` to see request methods and URLs, response status, and elapsed time without enabling body logging.

```yaml
logging:
  level:
    "com.example.orders.InventoryClient": DEBUG

spring:
  cloud:
    openfeign:
      client:
        config:
          inventory:
            loggerLevel: BASIC
```

Start order-service with inventory-service stopped. There is no request to log at startup. Once the controller from the final section is in place, start inventory-service and call checkout. Watch the inventory request go out, then repeat with an unknown SKU to see a downstream `404`. For a debugger view, put breakpoints in `FeignClientFactoryBean.getObject` to see client construction and `SynchronousMethodHandler.invoke` to see a request execute. The former is hit when the client bean is obtained; the latter is hit for each HTTP method invocation.

**Key points**
- Spring registers the client and Feign interprets the method annotations before the first lookup.
- Each invocation expands a fresh request and hands it to the configured transport.
- The calling thread waits for I/O and decoding; an interface does not make the call asynchronous.
- An HTTP error response and a transport failure take different paths.

## Handle Failure Without Inventing Stock

A checkout endpoint should tell users whether inventory is short, the SKU does not exist, or the service cannot verify stock. Those answers lead to different actions. A shopper might reduce the quantity after a genuine stock shortage. That advice is misleading if the only thing order-service knows is that inventory-service timed out.

Here is the wrong approach. It returns the same answer for a valid count of zero and for a failed network call. A developer reading the method name has no way to tell that `false` also means “we did not get an answer.”

```java
package com.example.orders;

import feign.FeignException;

public final class UnreliableStockCheck {

    private final InventoryClient inventoryClient;

    public UnreliableStockCheck(InventoryClient inventoryClient) {
        this.inventoryClient = inventoryClient;
    }

    public boolean hasEnough(String sku, int quantity) {
        try {
            return inventoryClient.findItem(sku).available() >= quantity;
        } catch (FeignException failure) {
            return false; // A failed lookup is not a stock count.
        }
    }
}
```

Use the `StockCheckService` from the earlier section instead: it compares quantities only after it receives an item. Translate failures at the order HTTP boundary. The controller maps an upstream `404` to `404 Not Found`, an I/O failure reported by Feign with status `-1` to `503 Service Unavailable`, and other caught Feign failures to `502 Bad Gateway`. These are choices for the order API, not statuses that Feign automatically sends to the user.

```mermaid
flowchart LR
    L["Inventory lookup"] -->|"Valid item"| C["200 with stock decision"]
    L -->|"Upstream HTTP 404"| M["404 unknown SKU"]
    L -->|"I/O failure reported with status -1"| T["503 lookup unavailable"]
    L -->|"Other caught Feign failure"| U["502 lookup failed"]
```

1. `Inventory lookup` asks for the count before the order endpoint makes a stock decision.
2. A valid item produces `200` with a stock decision. The decision is `false` if the requested quantity exceeds the count.
3. An upstream HTTP `404` produces checkout `404`. With the demo’s route in place, this means the SKU is unknown.
4. An I/O failure thrown by the HTTP client before it returns a Feign response, such as a refused connection, is reported with status `-1` and produces checkout `503`.
5. Other caught Feign failures produce checkout `502`. This includes other upstream HTTP errors and failures Feign reports while reading or decoding a response it has already received.

Set timeout values from the caller’s time budget. If the checkout endpoint has 1,200 milliseconds to respond, letting a single downstream wait take that entire budget leaves no time for other work or for sending the response. The example’s `300` and `800` are starting values, not guarantees: DNS lookup, connection acquisition, and multiple reads can all affect total elapsed time. In particular, a read timeout is not necessarily a cap on the time to receive the whole response.

Under load, think about concurrent waits as well as the latency of one call. If checkout receives 100 requests per second and each spends roughly one second waiting on inventory, roughly 100 requests can be in flight on that dependency alone. That is an illustration of requests accumulating, not a benchmark. Connection reuse helps avoid repeated setup, but a transport with a finite connection pool can still make requests wait for a connection. Checkout can run out of useful capacity even though its own code is doing little computation.

Do not add retries just to make intermittent failures disappear from the logs. This lookup is a read, but another attempt still consumes capacity at inventory-service and time in checkout. A write is riskier: a response can be lost after the server has already applied the change. Before adding any retry layer, decide which failures merit another attempt and how much time the caller can spare.

**Key points**
- Report “not enough stock” only when you have a valid stock count.
- Keep connection and read timeouts finite; neither replaces a whole-request deadline.
- Watch concurrent waiting under load, not just individual request duration.
- Treat retries as extra downstream work, not free reliability.

## What OpenFeign Is NOT

```mermaid
flowchart LR
    F["OpenFeign client"] -->|"Needs an address"| A["Routing"]
    B["Caller execution"] -->|"Waits for this synchronous call"| F
    F -->|"Declares the client’s side of"| H["HTTP contract"]
    C["Contract verification"] -->|"Checks the deployed server against"| H
```

1. The `OpenFeign client` describes and executes the outgoing HTTP request. It does not own every part of inter-service communication.
2. `Routing` decides which address receives the request. The client needs that address whether it comes from a literal URL or from a separate name-based routing mechanism.
3. `Caller execution` determines what waits for the result. With this client the caller cannot proceed past `findItem` until the call returns or fails.
4. `Contract verification` checks that the server actually honors the shared API agreement. A Java interface describes what the client expects; it is not proof that the deployed server delivers it.

### Not Service Discovery

Service discovery means obtaining the addresses of running instances from a service name. Load balancing means choosing one of those instances for a request. The example has neither: it uses the configured URL every time. Changing the client name does not change the destination when a URL is present.

To use Spring Cloud LoadBalancer with Feign, add `spring-cloud-starter-loadbalancer`, omit the URL both from `@FeignClient` and from client configuration, and provide a source of service instances. The client name then needs to match the service ID supplied by that source. For example, the direct URL demo calls its client `inventory` but the server configured below calls itself `inventory-service`; align those names if the instance source uses `inventory-service`. Removing the URL without supplying instances is not a migration plan.

### Not Asynchronous Messaging

Asynchronous messaging lets a caller submit work without waiting for the receiver to complete it. A synchronous Feign lookup does not do that. The checkout response depends on the current inventory response, so a slow inventory call delays checkout.

Use this pattern when the caller truly needs an immediate answer. If the product can accept a pending order and confirm it later, first decide what that pending state means. Moving the same blocking call onto another thread does not create a pending order or define how it eventually gets confirmed.

### Not a Guarantee of Compatibility

The Java compiler checks that `findItem` accepts a `String` and that callers use the return value as an `InventoryItem`. It cannot check the route or the response from a separately deployed server. The inventory team could rename `available` or change it to a nested object without causing an order-service compilation error.

Test over HTTP with representative responses: a known SKU, an unknown SKU, and an upstream error. Assert both the outgoing path and the resulting decision or error. If a field is required for a decision, verify that its absence is detected; do not assume every JSON mapping difference produces an exception. A unit test that replaces `InventoryClient` with a stub is useful for stock rules, but it does not exercise annotations, the actual URL, or response decoding.

**Key points**
- Feign uses a destination; service discovery and load balancing are separate responsibilities.
- A synchronous lookup waits for an answer even though the call is written as a Java method.
- Compilation checks Java types, not live HTTP compatibility.

## Putting It All Together

Build the other end of the call so you can verify both the success path and the failure paths. The inventory application below uses fixed counts for two SKUs. It needs Spring MVC but not OpenFeign: it receives requests and does not make outgoing ones in this example.

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InventoryApplication {

    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}
```

```java
package com.example.inventory;

import java.util.Map;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InventoryController {

    private static final Map<String, Integer> STOCK = Map.of(
            "SKU-42", 7,
            "SKU-17", 0);

    @GetMapping("/inventory/{sku}")
    public ResponseEntity<StockResponse> findItem(@PathVariable("sku") String sku) {
        Integer available = STOCK.get(sku);
        if (available == null) {
            return ResponseEntity.notFound().build();
        }
        return ResponseEntity.ok(new StockResponse(sku, available));
    }

    public record StockResponse(String sku, int available) {
    }
}
```

`StockResponse` belongs to the inventory application. `InventoryItem` belongs to the order application. They do not have to share a Java package or a dependency. The agreement is the JSON field names and their meanings. This is why testing the HTTP boundary matters even if both teams use Java records.

Set the server address in inventory-service’s `application.yml`. The port must match the URL that order-service uses.

```yaml
spring:
  application:
    name: inventory-service

server:
  port: 8081
```

Now add the order controller. It rejects non-positive quantities before calling inventory. It catches `RetryableException` before the broader `FeignException` and checks its status. In this configuration, status `-1` identifies an I/O failure from the HTTP client, such as a refused connection. The default error decoder can also produce a `RetryableException` for an HTTP error with a valid `Retry-After` header; that exception carries the upstream HTTP status.

```java
package com.example.orders;

import feign.FeignException;
import feign.RetryableException;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class CheckoutController {

    private final StockCheckService stockCheckService;

    public CheckoutController(StockCheckService stockCheckService) {
        this.stockCheckService = stockCheckService;
    }

    @GetMapping("/checkout/availability/{sku}")
    public Availability check(
            @PathVariable("sku") String sku,
            @RequestParam("quantity") int quantity) {
        if (quantity < 1) {
            throw new ResponseStatusException(
                    HttpStatus.BAD_REQUEST, "Quantity must be positive");
        }

        try {
            return new Availability(sku, quantity, stockCheckService.hasEnough(sku, quantity));
        } catch (FeignException.NotFound failure) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Unknown SKU", failure);
        } catch (RetryableException failure) {
            if (failure.status() == HttpStatus.NOT_FOUND.value()) {
                throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Unknown SKU", failure);
            }
            if (failure.status() == -1) {
                throw new ResponseStatusException(
                        HttpStatus.SERVICE_UNAVAILABLE, "Inventory lookup unavailable", failure);
            }
            throw new ResponseStatusException(
                    HttpStatus.BAD_GATEWAY, "Inventory lookup failed", failure);
        } catch (FeignException failure) {
            throw new ResponseStatusException(
                    HttpStatus.BAD_GATEWAY, "Inventory lookup failed", failure);
        }
    }

    public record Availability(String sku, int quantity, boolean enough) {
    }
}
```

```mermaid
sequenceDiagram
    participant B as Caller
    participant O as CheckoutController
    participant S as StockCheckService
    participant F as InventoryClient
    participant I as InventoryController
    B->>O: Check SKU-42 quantity 2
    O->>S: hasEnough SKU-42, 2
    S->>F: findItem SKU-42
    F->>I: GET /inventory/SKU-42
    I-->>F: 200 with available 7
    F-->>S: InventoryItem with 7
    S-->>O: true
    O-->>B: 200 with enough true
```

1. `Caller` asks `CheckoutController` to `Check SKU-42 quantity 2`.
2. `CheckoutController` validates the quantity and calls `hasEnough SKU-42, 2` on `StockCheckService`.
3. `StockCheckService` calls `findItem SKU-42` on `InventoryClient` to get the current stock count.
4. `InventoryClient` sends `GET /inventory/SKU-42` to the inventory application, where Spring MVC dispatches it to `InventoryController`.
5. `InventoryController` finds seven units in its map and returns `200 with available 7`.
6. `InventoryClient` decodes the response and returns an `InventoryItem with 7` to `StockCheckService`.
7. `StockCheckService` compares seven with two and returns `true` to `CheckoutController`.
8. `CheckoutController` returns `200 with enough true` to `Caller`. The lookup has not changed the stock count.

Run `mvn spring-boot:run` from each project root in separate terminals. Use `curl -i` to see both the status and the body, starting with the inventory URL so that you can check the upstream contract before involving checkout.

```bash
curl -i 'http://localhost:8081/inventory/SKU-42'
curl -i 'http://localhost:8080/checkout/availability/SKU-42?quantity=2'
curl -i 'http://localhost:8080/checkout/availability/SKU-17?quantity=2'
curl -i 'http://localhost:8080/checkout/availability/SKU-99?quantity=2'
```

The first request returns `200` with an `available` count of `7`. The next two return `200` with `enough` set to `true` and `false`, respectively. The last returns `404`. Then stop inventory-service and repeat the checkout request for `SKU-42`. With the demo’s direct local connection refused, checkout returns `503` rather than a successful stock decision. That distinction is what keeps the short client call honest: a number, a missing SKU, and a failed lookup are three different results.

**Key points**
- Verify the server’s HTTP response before debugging the client that consumes it.
- Confirm success, zero stock, an unknown SKU, and a stopped dependency separately.
- Keep `InventoryClient` focused on transport and `StockCheckService` focused on the decision.
- Treat the result as a stock snapshot, never a reservation.
