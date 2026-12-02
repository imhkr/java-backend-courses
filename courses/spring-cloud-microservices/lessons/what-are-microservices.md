# What are Microservices?

On Tuesday morning, a shop changes how it names the bins that hold its products. The change has nothing to do with taking orders, but both features run in the same application. The team ships a new version of the whole application to put the new bin labels into use.

Then a slow stock lookup starts holding up checkout. Inside the application, the order code calls the stock code like any other Java method. That makes the code easy to follow, but the stock lookup and checkout still compete for resources in the same running program.

The team separates the two responsibilities. Orders still accepts order requests. Inventory now answers stock questions in its own running application, on its own release schedule. The next bin-label change goes out without replacing Orders, as long as Inventory keeps answering the stock question in the agreed format.

The separation brings a new question. When Inventory does not answer, Orders can no longer treat that as a stock count of zero. It must decide what to tell the caller when it does not know. That decision, not the number of applications in the repository, is where the architecture starts to matter.

**A microservice is an independently deployable application that owns a business capability, such as managing inventory, and exposes it through a defined interface.**

## Start With Ownership

A business capability is something the business needs to do. Inventory answers questions about stock and decides what counts as available. Orders accepts orders and records their progress. Neither is a synonym for a database table: one capability can involve many tables, rules, and workflows.

A service boundary says which application owns a decision and how other applications can ask for it. Here, Inventory decides whether a quantity is available. Orders decides what that answer means for an order. Orders does not read Inventory's storage and repeat its stock rules. If Inventory changes how it counts products that are being inspected for damage, it can change that rule in one place.

An interface defines what callers can ask and what answers they can expect. For a remote call, that agreement is called a contract. It includes the meaning of the answer, not just the names of the fields. For example, a successful answer of `false` means Inventory checked and could not find enough stock. An unavailable answer means the check could not be completed. Those are different facts even if neither lets the buyer proceed.

```mermaid
flowchart LR
    Buyer["Buyer"] -->|"asks to check an order"| Orders["Orders"]
    Orders -->|"asks about stock"| Inventory["Inventory"]
    Inventory -->|"reads its own counts"| Stock["Stock counts"]
    Stock -->|"returns the count"| Inventory
    Inventory -->|"returns a stock answer"| Orders
    Orders -->|"returns a checkout answer"| Buyer
```
1. Buyer asks Orders to check an order. Buyer does not need to know how the shop counts stock.
2. Orders asks Inventory about stock because Inventory owns that decision.
3. Inventory reads Stock counts, the data it owns and is allowed to interpret.
4. Stock counts returns the count to Inventory. Orders never reads it directly.
5. Inventory returns a stock answer to Orders without exposing its storage details.
6. Orders returns a checkout answer to Buyer. It decides how to express Inventory's answer in the order workflow.

Independently deployable means the team can put a new version of one service into use without putting a new version of the other into use at the same time. It does not mean Orders never needs Inventory while serving a request. In this design, the services can release separately but are connected at run time. That distinction explains why deployments can get easier while individual requests get harder to operate.

Start with a reason to pay for the boundary. A small team changing both features together may be better served by keeping them in one application with separate Java modules. If Inventory changes on a different schedule, has a different workload, or needs its own operating limits, making it a separate application can earn its keep. The split should protect a decision or solve a delivery problem, not just produce another project.

**Key points**
- Inventory owns the stock decision; Orders owns what it means for checkout.
- A contract describes what answers mean, including the difference between “no” and “unknown.”
- Independent deployment does not imply independence at run time.

## Build One Stock Check

Build two Spring Boot applications. Both use `spring-boot-starter-webmvc` to accept HTTP requests. Orders also uses `spring-boot-starter-restclient` to send them. Put each application and its `application.yml` in a separate project. Their Java packages differ so you can tell which application owns each piece of code.

An HTTP endpoint is a method and path a caller can use over HTTP. Inventory exposes `GET /inventory/{sku}?quantity=2`, where a SKU is a code that identifies a product. The response contains one JSON field, `available`. The example keeps stock counts in memory and never reserves or subtracts stock. It answers whether the requested quantity appears available at the time of the check, not whether stock will still be available when someone places the order.

```mermaid
flowchart LR
    Curl["Buyer command"] -->|"POST /order-checks"| OrderApp["Orders on 8080"]
    OrderApp -->|"GET /inventory/MUG-RED?quantity=2"| StockApp["Inventory on 8081"]
    StockApp -->|"available true or false"| OrderApp
    OrderApp -->|"200, 409, or 503"| Curl
```
1. Buyer command sends a `POST /order-checks` request to Orders on 8080 with a SKU and quantity.
2. For a check of two red mugs, Orders on 8080 sends `GET /inventory/MUG-RED?quantity=2` to Inventory on 8081.
3. Inventory on 8081 returns `available: true` or `available: false` if it completes the check. If the call fails, Orders on 8080 has no stock answer to use.
4. Orders on 8080 returns `200` for an available item, `409` for confirmed insufficient stock, or `503` when the stock check fails. These are outcomes for valid buyer requests.

In the Inventory project, use `InventoryApplication.java` as the entry point. Use nonblank SKUs that can be passed as one URL path segment, such as `MUG-RED`. If a SKU reaches the controller and passes validation but is not in the count map, the check uses zero available units.

```java
package com.example.inventory;

import java.util.Map;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@SpringBootApplication
public class InventoryApplication {

    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}

@RestController
class InventoryController {

    private final Map<String, Integer> stockCounts = Map.of("MUG-RED", 3);

    @GetMapping("/inventory/{sku}")
    public StockAnswer checkStock(
            @PathVariable("sku") String sku,
            @RequestParam("quantity") int quantity) {
        if (sku.isBlank() || quantity < 1) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        return new StockAnswer(stockCounts.getOrDefault(sku, 0) >= quantity);
    }

    public record StockAnswer(boolean available) {}
}
```

Inventory's `src/main/resources/application.yml` gives it a port separate from Orders so you can run both on one machine.

```yaml
server:
  port: 8081
```

In the Orders project, use `OrdersApplication.java` as the entry point. Orders creates one `RestClient`, Spring's synchronous HTTP client. Synchronous means the calling code waits for the result before it proceeds. Orders also sets limits on connecting and waiting for a response so it does not wait indefinitely during common network failures.

```java
package com.example.orders;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @Bean
    RestClient inventoryRestClient(@Value("${inventory.base-url}") String baseUrl) {
        HttpClient transport = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(500))
                .build();
        JdkClientHttpRequestFactory requestFactory =
                new JdkClientHttpRequestFactory(transport);
        requestFactory.setReadTimeout(Duration.ofSeconds(1));
        return RestClient.builder()
                .baseUrl(baseUrl)
                .requestFactory(requestFactory)
                .build();
    }
}
```

In `InventoryClient.java`, keep the remote call separate from the code that decides what to send back to the buyer. Orders declares its own representation of the reply. The two projects agree on JSON; neither imports a Java type from the other. The boxed `Boolean` lets Orders detect an absent or null `available` field rather than treating it as `false`.

```java
package com.example.orders;

import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

@Component
public class InventoryClient {

    private final RestClient inventoryRestClient;

    public InventoryClient(RestClient inventoryRestClient) {
        this.inventoryRestClient = inventoryRestClient;
    }

    public boolean checkStock(String sku, int quantity) {
        StockReply reply = inventoryRestClient.get()
                .uri("/inventory/{sku}?quantity={quantity}", sku, quantity)
                .retrieve()
                .body(StockReply.class);

        if (reply == null || reply.available() == null) {
            throw new RestClientException("Inventory response has no stock answer");
        }
        return reply.available();
    }

    public record StockReply(Boolean available) {}
}
```

In `OrderCheckController.java`, a definite negative is a conflict with current stock. A failed check means Orders could not determine availability for that request. Orders deliberately does not pass Inventory's raw HTTP errors through to the buyer: the two endpoints have different callers and different contracts.

```java
package com.example.orders;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClientException;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class OrderCheckController {

    private final InventoryClient inventoryClient;

    public OrderCheckController(InventoryClient inventoryClient) {
        this.inventoryClient = inventoryClient;
    }

    @PostMapping("/order-checks")
    public ResponseEntity<CheckResult> check(@RequestBody CheckRequest request) {
        if (request.sku() == null || request.sku().isBlank() || request.quantity() < 1) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }

        try {
            if (!inventoryClient.checkStock(request.sku(), request.quantity())) {
                return ResponseEntity.status(HttpStatus.CONFLICT)
                        .body(new CheckResult("INSUFFICIENT_STOCK"));
            }
            return ResponseEntity.ok(new CheckResult("STOCK_AVAILABLE"));
        } catch (RestClientException failure) {
            // A failed call supplies no evidence about the stock count.
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
                    .body(new CheckResult("STOCK_CHECK_UNAVAILABLE"));
        }
    }

    public record CheckRequest(String sku, int quantity) {}

    public record CheckResult(String outcome) {}
}
```

Orders' `src/main/resources/application.yml` points at Inventory. This is a local development address: `localhost` means the machine or container where the Orders process runs, not wherever Inventory happens to be.

```yaml
server:
  port: 8080
inventory:
  base-url: "http://localhost:8081"
```

With both applications running, send these requests. The `-i` flag includes the HTTP status and headers. The first request returns `200` because two mugs are available; the second returns `409` because the count is three, not four. Stop Inventory and repeat the first request. Orders can still accept the request, but returns `503` because it cannot obtain a stock answer.

```bash
curl -i http://localhost:8080/order-checks \
  --json '{"sku":"MUG-RED","quantity":2}'

curl -i http://localhost:8080/order-checks \
  --json '{"sku":"MUG-RED","quantity":4}'
```

**Key points**
- Run the services as separate applications and share a wire contract, not Java objects.
- `200`, `409`, and `503` distinguish available stock, insufficient stock, and an unavailable check.
- A check reads stock; it does not reserve it or place an order.

## Under the Hood

The most important line in this example is `.body(StockReply.class)`. It looks like a local call returning an object. In fact, it sends a request to another Java process, waits for a response, and constructs a new object from the bytes it receives. To see where the time goes and what can fail, first separate the work that takes place once at startup from the work that happens on every request.

At startup, each `SpringApplication.run` creates its own application context, the Spring container that builds and holds managed objects called beans. Spring discovers each application's controllers. In Orders, it calls the `inventoryRestClient` bean method, injects the resulting `RestClient` into `InventoryClient`, and injects `InventoryClient` into `OrderCheckController`. The client holds the base URL and an HTTP request factory, which adapts Spring's outgoing requests to the JDK client. Building those objects does not send a stock request or establish that Inventory is running.

Spring MVC prepares the incoming routes during startup as well. `RequestMappingHandlerMapping` detects the controller methods and builds a registry that associates request conditions, such as `POST` and `/order-checks`, with those methods. The registry saves the application from scanning controller annotations on each request. Spring Boot creates embedded Tomcat during context refresh, but the listening port only opens when the web-server lifecycle starts, after singleton beans have been built. Orders and Inventory do all of this separately. There is no shared context, route registry, or Java heap.

The following trace shows the successful path. `Orders MVC` and `Stock MVC` include their respective controller calls. `InventoryClient` is the Orders component that calls `RestClient` and validates the reply. `HTTP client` represents `RestClient` and its JDK transport.

```mermaid
sequenceDiagram
    participant Buyer as Buyer
    participant Orders as Orders MVC
    participant InventoryClient
    participant Client as HTTP client
    participant Stock as Stock MVC
    participant Counts as Stock counts
    Buyer->>Orders: POST /order-checks with SKU and quantity
    Orders->>InventoryClient: checkStock for MUG-RED, quantity 2
    InventoryClient->>Client: Request stock reply
    Client->>Stock: GET /inventory/MUG-RED?quantity=2
    Stock->>Counts: Read MUG-RED
    Counts-->>Stock: Count 3
    Stock-->>Client: 200 with available=true
    Client-->>InventoryClient: StockReply with available=true
    InventoryClient-->>Orders: true
    Orders-->>Buyer: 200 with outcome=STOCK_AVAILABLE
```
1. Buyer sends `POST /order-checks` with a JSON body. Tomcat gives the incoming request to the servlet stack in Orders MVC.
2. Orders MVC decodes the body and invokes its controller, which calls `InventoryClient.checkStock("MUG-RED", 2)`.
3. `InventoryClient` uses `RestClient` to expand the URI template and send `GET /inventory/MUG-RED?quantity=2`. The new request does not carry the Java request object or use the buyer's original HTTP connection.
4. Stock MVC matches the inventory route, binds the SKU and quantity, and asks Stock counts for `MUG-RED`.
5. Stock counts returns `3` from the in-memory map. Stock MVC compares it with `2` and produces a positive answer.
6. Stock MVC writes a `200` response containing JSON with `available` set to `true`. HTTP client receives the response.
7. `RestClient` decodes the body into `StockReply`. `InventoryClient` checks that the reply and its `available` field are non-null, then returns the primitive `true` to the Orders controller.
8. Orders MVC writes its own `200` JSON response with `outcome` set to `STOCK_AVAILABLE` and returns it to Buyer.

On the way in, `DispatcherServlet` coordinates request handling. It asks `RequestMappingHandlerMapping` for the handler, then delegates invocation to `RequestMappingHandlerAdapter`. For `@RequestBody`, the adapter's argument resolution uses an HTTP message converter to turn JSON into `CheckRequest`. The converter uses Jackson in this application. A malformed JSON body can fail at this step before the controller or Inventory sees anything. If the body deserializes to a `CheckRequest` with a negative `quantity`, such as `-1`, the controller rejects it in its input check.

On the way out from Orders, `.get()` and `.uri(...)` describe the request. `.retrieve()` gives you a response specification. `.body(StockReply.class)` is the terminal operation here: execution reaches `JdkClientHttpRequestFactory`'s request implementation and the JDK `HttpClient`. The JDK client can reuse an existing connection to the destination; otherwise it needs a new connection. Reusing a connection saves setup work, but it does not make the remote check a local call. Orders still has to send the request, wait while Inventory handles it, and read a response.

On arrival at Inventory, its own Tomcat and `DispatcherServlet` handle the second request. The method parameters come from the path and query string, not a JSON request body. The comparison itself is just a map lookup followed by an integer comparison. On return, the message converter writes `StockAnswer` as JSON. Orders checks the downstream response status and decodes the successful body into its separate `StockReply` type. The Java record that Inventory constructed never leaves its process.

With the ordinary blocking servlet setup shown here, the Orders request thread remains occupied while `RestClient` waits. JDK HTTP transport work can run on other threads, but that does not free the calling request thread to serve another request. Inventory uses a request thread of its own when it receives the call. A single buyer action can therefore occupy capacity in both applications, including time spent waiting rather than computing.

If Inventory returns a 4xx or 5xx status, `retrieve()` applies its default error handling when the response is processed. If Orders cannot connect, the call fails without an Inventory HTTP response at all. The controller maps those client failures to the same public `503` in this exercise. They remain different events to investigate: an unexpected `404` can mean the configured path is wrong, while a connection refusal can mean nothing is listening at the configured address.

### See It Yourself

Run the two applications in separate consoles. Set a breakpoint on `stockCounts.getOrDefault(...)` in Inventory and one on `return reply.available();` in Orders. Temporarily lengthen the client's read timeout for this debugging run so you have time to step. Send the first `curl` request. Inventory stops first, while the Orders request is waiting for a response. Resume Inventory and Orders stops after decoding it. With Inventory stopped instead, set a breakpoint in the `catch` block: the Orders controller reaches that breakpoint without ever reaching the successful return in `InventoryClient`.

**Key points**
- Startup builds clients and route mappings; it does not verify that a remote service can answer.
- An HTTP call crosses a process boundary as bytes, not as Java objects.
- A synchronous caller occupies a request thread while it waits for its dependency.
- A bad response status and no response at all can share a public outcome but need different diagnosis.

## Design for a Slow or Missing Answer

The most dangerous stock-check bug is not an error page. It is a believable answer that is wrong. If you turn every remote failure into `false`, checkout looks healthy while it rejects orders that could have been filled. A count of seats, credit, or capacity would have the same problem: an outage is not a business decision.

This alternative `MisleadingOrderCheck.java` compiles, but it erases information the caller needs. Do not wire it into the application.

```java
package com.example.orders;

import org.springframework.web.client.RestClientException;

public final class MisleadingOrderCheck {

    private final InventoryClient inventoryClient;

    public MisleadingOrderCheck(InventoryClient inventoryClient) {
        this.inventoryClient = inventoryClient;
    }

    public OrderCheckController.CheckResult check(String sku, int quantity) {
        try {
            return new OrderCheckController.CheckResult(
                    inventoryClient.checkStock(sku, quantity)
                            ? "STOCK_AVAILABLE"
                            : "INSUFFICIENT_STOCK");
        } catch (RestClientException failure) {
            // Wrong: a failed HTTP call is not a negative stock answer.
            return new OrderCheckController.CheckResult("INSUFFICIENT_STOCK");
        }
    }
}
```

The correct controller keeps “could not check” separate from “checked and found too little.” Preserve that distinction in operations as well. Count unavailable checks separately from legitimate stock conflicts. For each failed call, capture enough information to distinguish a connection failure, a slow response, and a response that breaks the contract. A buyer needs one clear outcome; an operator needs to know which kind of failure produced it.

```mermaid
flowchart TD
    Check["Stock check"] -->|"call completes"| Reply["Stock answer"]
    Check -->|"call fails"| Unknown["Unknown stock"]
    Reply -->|"true"| Available["200 available"]
    Reply -->|"false"| Conflict["409 insufficient"]
    Unknown -->|"report unavailable"| Unavailable["503 unavailable"]
```
1. Stock check yields Stock answer only if Orders receives and decodes a usable reply.
2. Stock check yields Unknown stock if the call fails, including when there is no usable reply.
3. Stock answer with `true` becomes `200 available`. Orders reports what was observed, not a reservation.
4. Stock answer with `false` becomes `409 insufficient`. This is a business result, not an outage.
5. Unknown stock becomes `503 unavailable`. The buyer is told that the check could not be completed.

Under load, waiting is a capacity cost. If stock replies slow down while buyer traffic stays steady, more Orders requests are in flight at once. Enough waiting requests can occupy the available server workers, so even requests that do not ask Inventory may have trouble getting served. Separate deployments provide a place to set resource limits; they do not prevent this failure by themselves.

The `500` millisecond connect timeout governs establishing a new connection. The one-second read setting configures the request timeout through the JDK request factory. Neither setting establishes a one-second deadline for the entire checkout: Orders also does work before and after the call, and this configuration is not a guarantee that all response-body processing finishes within that time. Choose limits that fit the time the buyer can wait, and measure the behavior when Inventory is slow, not just when it is stopped.

A retry is an additional attempt after a failure. This example does not retry at the application level. Guessing that another attempt will help is risky when Inventory is already overloaded: another attempt adds work to the system that is struggling to finish its first attempts. If you later introduce retries, decide which failures might clear, how much time remains, and whether the operation can be repeated without creating an extra business effect. A read that checks stock and a write that places an order are different decisions.

Finally, protect release independence. If Inventory replaces `available` with `inStock` in a single release, the Orders version already running has no value for the field it expects. The explicit null check rejects that reply rather than making a false stock claim. A safer release keeps the old answer valid while callers migrate. Verify the expected request and response against the versions you intend to run together; compiling two projects separately cannot prove they still understand each other.

**Key points**
- Do not turn an unavailable or malformed reply into a normal negative result.
- Waiting consumes capacity even while the caller does no useful computation.
- Timeouts and retry decisions must fit the caller's total time budget.
- Release services independently by keeping contracts compatible across running versions.

## What Microservices Are NOT

```mermaid
flowchart TD
    Proposal["Proposed split"] -->|"only splits source code"| Modules["One deployable"]
    Proposal -->|"releases must move together"| Lockstep["Lockstep releases"]
    Proposal -->|"assumes more instances increase capacity"| Capacity["Unproven capacity"]
```
1. Proposed split leads to One deployable when the change only reorganizes source code. That may be good design, but it does not create another unit you can release.
2. Proposed split leads to Lockstep releases when each change requires simultaneous upgrades. The network boundary exists, but the release independence does not.
3. Proposed split leads to Unproven capacity when the argument is only that more processes should serve more traffic. You still need to locate the bottleneck and test under load.

### Not a Folder Layout

A deployable is a unit that you can put into operation on its own. A single Spring Boot application can have clean `orders` and `inventory` packages and still be one deployable. That design is often enough and makes calls cheaper to test and execute. Splitting modules into applications adds operational work; it does not automatically improve the boundaries between them. A single repository, on the other hand, can contain multiple services if each can be built and released on its own.

### Not a Chain of Mandatory Joint Releases

If every Inventory change requires a matching Orders release, you have introduced a network call without getting practical release independence. Sharing a storage layout is one way to end up there: if Orders directly reads Inventory's tables, an Inventory schema change can break Orders even if the HTTP response stays the same. The problem is not where the database server runs. It is that two applications now depend on a representation one of them should be free to change.

### Not an Automatic Capacity Upgrade

Scaling means adding capacity to serve more work. If stock lookups are the bottleneck, you may be able to add Inventory instances without adding Orders instances. That helps only if the extra instances have useful work they can do independently. If all of them queue behind the same expensive database operation, you may have added more waiting clients rather than more useful capacity. Also, every separate application needs a release process and someone to respond when it fails. Count those costs when deciding whether to split.

**Key points**
- Code organization and independent deployment are different properties.
- A remote API cannot protect release independence if callers bypass it to read private data.
- Separate scaling is an option to test, not a capacity gain to assume.

## Putting It All Together

Start from the change you want to make safer. In the shop, Inventory should be able to change how it counts stock without forcing an Orders release. A stock-check contract makes that possible by letting Orders depend on an answer rather than on the count rules. The use of HTTP is a consequence of deciding that the two applications should run separately, not the reason to separate them.

```mermaid
flowchart LR
    Change["Change to stock rules"] -->|"assign responsibility"| Owner["Inventory owns the rule"]
    Owner -->|"keep answers compatible"| Contract["Stock check contract"]
    Contract -->|"exercise both paths"| Trial["Normal and failed calls"]
    Trial -->|"verify independently"| Release["Inventory-only release"]
```
1. Change to stock rules is the concrete reason for examining the boundary. Keep the change focused on how availability is determined.
2. Inventory owns the rule, so it changes the calculation without giving Orders another copy of it.
3. Stock check contract preserves the meaning and format of the answer for the Orders version already deployed.
4. Normal and failed calls are both exercised. Orders should interpret a valid answer and should report an unavailable check when no answer is possible.
5. Inventory-only release verifies the benefit: deploy the Inventory change without rebuilding or restarting Orders, then confirm the Orders behavior still matches the contract.

You can rehearse this locally. Keep Orders running and change Inventory's initial mug count from `3` to `5`. Rebuild and restart only Inventory. A request for four mugs changes from `409` to `200` without a change to Orders. During the restart, requests that cannot reach Inventory may return `503`. You have demonstrated independent deployment, not interruption-free deployment. Those are separate properties.

The example leaves stock reservation out on purpose. Two buyers can both ask for the last mug and both receive a positive answer before either one attempts to buy it. A real reservation must make a decision and record it together under Inventory's control. Treating an earlier check as a promise would be incorrect even if the services were fast and never failed.

For your first split, ask whether the team knows who owns the decision, which running versions must understand each other, and what the caller should do when there is no answer. If those are hard to state, moving code into a second process will make the ambiguities more expensive. Keep the boundary explicit inside one application until you have a reason to place it on the network.

**Key points**
- Start with a business decision and a concrete reason to release it independently.
- Test the positive, negative, and unavailable outcomes before calling the boundary ready.
- Independent deployment does not guarantee uninterrupted requests or reserve stock.
