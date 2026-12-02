# Coupling, Cohesion and Clean Code

Your checkout endpoint works until the warehouse changes an error response. It used to return `409 Conflict` when stock ran out. After a deployment, it returns `422`. Your checkout code treats the new response as an unexpected failure, and customers see a generic error instead of being told that the item is unavailable.

You open the controller. One method validates the quantity, builds a warehouse URL, sends an HTTP request, and decides what the checkout customer sees. The method is only a few lines long. The problem is that changing the warehouse protocol means editing the code that owns the checkout policy.

You sketch two tests before changing anything. One should prove that checkout rejects a quantity of zero without contacting the warehouse. The other should prove that a warehouse `409` means “out of stock.” Those tests need different setups and fail for different reasons. That is a useful clue about where the code should split.

After the change, the checkout code asks for a stock reservation and gets a result it understands. One class translates warehouse HTTP responses. When the warehouse contract changes, you know where to make the edit and which test should catch a mistake.

**Coupling is what one part of the code needs to know about another, cohesion is how closely the work inside one part belongs together, and clean code makes both easy to see and change.**

## Follow the Change

A dependency is something a piece of code needs to do its job. Checkout needs an answer about stock; removing that dependency would remove part of checkout's job. It does not need to know that a particular server reports unavailable stock using `409`. The useful question is not “How do I eliminate dependencies?” It is “Which details does this caller actually need?”

A contract is the behavior a caller can rely on, including what an operation means and what happens when it cannot finish. In this example, a successful reservation sets aside the requested stock. A stock rejection means no reservation was made because the requested stock was unavailable. A timeout does not mean either of those things: the warehouse could have reserved the stock and lost the response. That distinction belongs in the contract even though Java cannot enforce it with types alone.

```mermaid
flowchart LR
    Request["Checkout request"] --> Controller["Checkout controller"]
    Controller --> Quantity["Quantity rule"]
    Controller --> Protocol["Warehouse HTTP protocol"]
    Controller --> Reply["Customer response"]
```
1. The Checkout request reaches the Checkout controller with a product code and a quantity.
2. The Checkout controller checks the Quantity rule. This is checkout policy: a customer must request at least one item.
3. The Checkout controller calls the Warehouse HTTP protocol. It knows the request path, the payload, and which status means there is no stock.
4. The Checkout controller builds the Customer response. It translates both an invalid quantity and a stock rejection into messages a customer can act on.

Cohesion is not the same as having only one method. A class that builds warehouse requests and interprets warehouse replies is cohesive: both jobs require knowledge of the same protocol. A controller that reads a checkout request and chooses a checkout response is cohesive for a different reason: both jobs describe the customer-facing API. The quantity rule belongs with the decision to attempt a reservation, so it still runs if a different entry point calls checkout later.

Look for changes that are likely to travel together. If the warehouse replaces `409` with `422`, its request and response translation may change. If checkout starts limiting each purchase to five units, the quantity rule changes. Neither change requires the other. That is a stronger reason to split the code than method length or the number of imports.

There is a cost to the split. A reader now follows a call across multiple files instead of reading one method top to bottom. Pay that cost when it buys something concrete: an isolated protocol change, a useful test without network setup, or a rule that applies across entry points. For a short-lived internal script with one caller and no meaningful policy to separate, the direct version may be easier to maintain.

**Key points**
- Keep necessary dependencies; remove knowledge the caller does not need.
- Group code that changes for the same reason, not code that happens to run together.
- Use likely changes and tests to decide where a split pays for itself.

## Give Each Class a Job

Start with the working but tightly coupled version. A product code, also called a stock-keeping unit or SKU, identifies the item. The customer submits it with a quantity. For this example, the warehouse endpoint returns a successful HTTP status when it reserves stock and `409` when it cannot. The original controller handles both contracts directly:

```java
package com.example.checkout;

import java.util.Map;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientResponseException;

@RestController
public class CoupledCheckoutController {
    private final RestClient warehouseClient;

    public CoupledCheckoutController(RestClient warehouseClient) {
        this.warehouseClient = warehouseClient;
    }

    @PostMapping("/checkout")
    public ResponseEntity<String> checkout(
            @RequestParam("sku") String sku,
            @RequestParam("quantity") int quantity) {
        if (quantity < 1) {
            return ResponseEntity.badRequest().body("Quantity must be positive");
        }

        try {
            var response = warehouseClient.post()
                    .uri("/api/stock/{sku}/reservations", sku)
                    .body(Map.of("quantity", quantity))
                    .retrieve()
                    .toBodilessEntity();
            if (!response.getStatusCode().is2xxSuccessful()) {
                throw new IllegalStateException("Unexpected warehouse response: "
                        + response.getStatusCode().value());
            }
        } catch (RestClientResponseException exception) {
            if (exception.getStatusCode().value() == 409) { // Warehouse rule inside checkout HTTP code.
                return ResponseEntity.status(HttpStatus.CONFLICT).body("Out of stock");
            }
            throw exception;
        }
        return ResponseEntity.ok("Reserved");
    }
}
```

Treat this as the before version, not a second controller to register alongside the replacement. Both declare `POST /checkout`; registering both makes startup fail, because Spring MVC rejects the ambiguous mapping when it registers the handler methods.

For the replacement, choose the names from the caller's point of view. `reserve` promises to attempt a change in stock, unlike `checkAvailability`, which suggests a read. `OUT_OF_STOCK` tells the caller what it can report. A boolean called `ok` would make it too easy to confuse stock rejection with a failed call. The following interface expresses the two normal outcomes; unexpected failures are propagated, not converted to one of those outcomes.

```java
package com.example.checkout;

public interface StockReservations {
    enum Outcome {
        RESERVED,
        OUT_OF_STOCK
    }

    Outcome reserve(String sku, int quantity);
}
```

The checkout service owns the rule about when to call that operation. It receives the dependency through its constructor rather than constructing an HTTP client. This is constructor injection: supplying a dependency when you construct the object so that the object starts life ready to use.

```java
package com.example.checkout;

import org.springframework.stereotype.Service;

@Service
public class CheckoutService {
    public enum Result {
        INVALID_QUANTITY,
        RESERVED,
        OUT_OF_STOCK
    }

    private final StockReservations reservations;

    public CheckoutService(StockReservations reservations) {
        this.reservations = reservations;
    }

    public Result checkout(String sku, int quantity) {
        if (quantity < 1) { // Reject invalid input before attempting a reservation.
            return Result.INVALID_QUANTITY;
        }

        return switch (reservations.reserve(sku, quantity)) {
            case RESERVED -> Result.RESERVED;
            case OUT_OF_STOCK -> Result.OUT_OF_STOCK;
        };
    }
}
```

The controller now translates checkout results into responses. The service result contains neither `ResponseEntity` nor an HTTP status. For example, if a command-line entry point were added, it could use the same service and print an error rather than constructing an HTTP response.

```java
package com.example.checkout;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CheckoutController {
    private final CheckoutService checkoutService;

    public CheckoutController(CheckoutService checkoutService) {
        this.checkoutService = checkoutService;
    }

    @PostMapping("/checkout")
    public ResponseEntity<String> checkout(
            @RequestParam("sku") String sku,
            @RequestParam("quantity") int quantity) {
        return switch (checkoutService.checkout(sku, quantity)) {
            case INVALID_QUANTITY -> ResponseEntity.badRequest().body("Quantity must be positive");
            case RESERVED -> ResponseEntity.ok("Reserved");
            case OUT_OF_STOCK -> ResponseEntity.status(HttpStatus.CONFLICT).body("Out of stock");
        };
    }
}
```

A concrete implementation of `StockReservations` owns the warehouse contract. It also distinguishes a successful response from a successful reservation: this particular contract is assumed to use `2xx` only for completed reservations. An API that returned `202 Accepted` for work still queued would need a different interpretation.

```java
package com.example.checkout;

import java.util.Map;

import org.springframework.http.MediaType;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientResponseException;

public class HttpStockReservations implements StockReservations {
    private final RestClient warehouseClient;

    public HttpStockReservations(RestClient warehouseClient) {
        this.warehouseClient = warehouseClient;
    }

    @Override
    public Outcome reserve(String sku, int quantity) {
        try {
            var response = warehouseClient.post()
                    .uri("/api/stock/{sku}/reservations", sku)
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(Map.of("quantity", quantity))
                    .retrieve()
                    .toBodilessEntity();

            if (!response.getStatusCode().is2xxSuccessful()) {
                throw new IllegalStateException("Unexpected warehouse response: "
                        + response.getStatusCode().value());
            }
            return Outcome.RESERVED;
        } catch (RestClientResponseException exception) {
            if (exception.getStatusCode().value() == 409) { // Translate the agreed stock-rejection status.
                return Outcome.OUT_OF_STOCK;
            }
            throw exception;
        }
    }
}
```

Put the connection address and dependency selection in configuration. A bean is an object managed by Spring. This `@Bean` method supplies the concrete implementation while declaring the contract other beans use. The connection address can vary by environment without changing the request path or the checkout policy.

```java
package com.example.checkout;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class CheckoutConfiguration {
    @Bean
    public StockReservations stockReservations(
            RestClient.Builder builder,
            @Value("${warehouse.base-url}") String baseUrl) {
        return new HttpStockReservations(builder.baseUrl(baseUrl).build());
    }
}
```

Use `spring-boot-starter-webmvc` and `spring-boot-starter-restclient` in a Spring Boot application that scans `com.example.checkout`. Put the classes in separate files named after their public types. With the replacement classes in place, use this application configuration for a warehouse listening on port `8081` locally:

```yaml
warehouse:
  base-url: "http://localhost:8081"
```

```mermaid
flowchart LR
    Controller["CheckoutController"] --> Service["CheckoutService"]
    Service --> Contract["StockReservations"]
    Config["CheckoutConfiguration"] --> Impl["HttpStockReservations"]
    Impl --> Contract
    Impl --> Client["RestClient"]
```
1. `CheckoutController` calls `CheckoutService` with the values it reads from the request. It translates the returned result into the customer-facing response.
2. `CheckoutService` calls `StockReservations` for valid quantities. It depends on the reservation contract, not on a warehouse path or status code.
3. `CheckoutConfiguration` constructs `HttpStockReservations` at startup. This is where the application chooses the implementation for this deployment.
4. `HttpStockReservations` implements `StockReservations`. It converts the warehouse's answer into the outcome promised to checkout.
5. `HttpStockReservations` calls `RestClient` to send the actual request. The HTTP dependency remains in the part of the code that needs it.

The application still makes the same network call. The improvement is that the reasons for editing each part are now visible. For example, changing the checkout API's rejected-stock response from plain text to JSON belongs in the controller, even if the warehouse keeps returning the same `409`.

**Key points**
- Name operations for what they promise and results for what they mean.
- Put protocol translation next to the code that speaks that protocol.
- Supply the concrete dependency in configuration rather than making the caller construct it.

## Under the Hood

There are two different events to trace: Spring builds the objects at startup, then those objects handle the request. The split changes which objects know about each other. It does not require a fresh dependency lookup or an extra thread for each request.

### At Startup

1. Spring registers definitions for the controller, service, configuration, and `@Bean` method. A bean definition is metadata describing how Spring can create a bean; it is not the object itself. Scanning registers annotated classes, and `ConfigurationClassBeanDefinitionReader` registers the definition for `stockReservations` from the `@Bean` method.
2. During creation of the ordinary, non-lazy singleton beans, the `DefaultListableBeanFactory` resolves the controller's need for a `CheckoutService` and the service's need for a `StockReservations`. A singleton here is one shared bean instance for a given bean definition in that container. The factory matches the requested type against its registered candidates; it finds the bean exposed by `stockReservations`. These are dependency requirements, not a guarantee about which bean Spring begins creating first.
3. Spring resolves the factory method's arguments. Boot provides the `RestClient.Builder`, and Spring resolves the `warehouse.base-url` property for the `String` parameter. The method builds the client and calls `new HttpStockReservations(...)`. That object becomes the reservation bean.
4. The service constructor stores the reservation bean in a `final` field. The controller constructor likewise stores the service. Those fields hold ordinary Java references. The interface describes the service's view of its dependency; it does not, by itself, cause Spring to generate a proxy.

### At Request Time

For a request with quantity `2`, the path looks like this. The diagram shows the stock-rejection case; the invalid-quantity case branches earlier and never reaches the client.

```mermaid
sequenceDiagram
    participant MVC as MVC
    participant Ctrl as Controller
    participant Svc as Service
    participant Stock as Warehouse adapter
    participant HTTP as RestClient
    MVC->>MVC: Match handler and bind SKU and quantity
    MVC->>Ctrl: Invoke checkout with bound arguments
    Ctrl->>Svc: Checkout with quantity 2
    Svc->>Stock: Reserve 2 units
    Stock->>HTTP: POST reservation
    HTTP-->>Stock: Throw for HTTP 409
    Stock-->>Svc: OUT_OF_STOCK
    Svc-->>Ctrl: OUT_OF_STOCK
    Ctrl-->>MVC: 409 and customer message
```
1. MVC, Spring's web request handling, matches the path and method. It binds the SKU and parses the quantity before invoking the Controller. A value that cannot be parsed as an integer fails there, before checkout policy runs.
2. The Controller calls the Service with quantity `2`. The Service checks whether checkout allows that quantity.
3. The Service calls the Warehouse adapter through the `StockReservations` reference. Here, an adapter is code that translates between the operation the caller needs and the protocol the dependency offers.
4. The Warehouse adapter constructs the reservation request and calls `RestClient`. The client writes the quantity as JSON and sends the POST to the configured warehouse.
5. When the warehouse responds with `409`, the default status handling in `RestClient` throws a `RestClientResponseException` subtype. The exception reaches the Warehouse adapter, which checks the status and handles this specific case.
6. The Warehouse adapter returns `OUT_OF_STOCK` to the Service. No raw HTTP status is passed back as the reservation outcome.
7. The Service returns its own `OUT_OF_STOCK` result to the Controller. At this point it has made a checkout decision without choosing a transport response.
8. The Controller returns a `ResponseEntity` with status `409` and the customer message to MVC. MVC writes them to the servlet response. The matching status numbers on the two sides are a coincidence of these two contracts, not a pass-through requirement.

At the web boundary, `DispatcherServlet` uses a handler mapping to find the method for `POST /checkout`. `RequestMappingHandlerAdapter` invokes that handler with the resolved arguments. This is why `"abc"` cannot become a quantity, while `0` can be parsed but still needs the service's business rule. The map in the warehouse implementation is a different piece of data: it contains the outbound JSON field `quantity`, not the incoming request parameters.

At the Java call boundary, the compiled call to `StockReservations.reserve` uses the JVM's `invokeinterface` instruction. It invokes the implementation on the actual receiver object, `HttpStockReservations` in this application. You can use a different implementation in a test without changing that call. This buys flexibility about which object receives the call, not insulation from what `reserve` promises to do.

In this synchronous application, the servlet request thread runs the controller, service, and warehouse implementation. It waits for the outbound call to finish. The singleton objects are shared across requests, but each invocation has its own arguments and local variables. The outbound payload map is created for that invocation. If you moved the current SKU into a mutable field on `CheckoutService`, requests could overwrite one another's values. Constructor injection gives a stable reference to a dependency; it does not make arbitrary state safe to share.

### See It Yourself

Set breakpoints in `CheckoutConfiguration.stockReservations`, `CheckoutService.checkout`, and `HttpStockReservations.reserve`. Start the application once. The configuration breakpoint is hit when Spring creates the reservation bean, not for every request. Then send these requests to an application listening on port `8080`, with the warehouse configured to return `409` for `PEN-42`:

```bash
curl -i -X POST 'http://localhost:8080/checkout?sku=PEN-42&quantity=0'
curl -i -X POST 'http://localhost:8080/checkout?sku=PEN-42&quantity=2'
```

The first request stops in the service and returns `400`; it never reaches the warehouse breakpoint. The second reaches both request-time breakpoints and returns `409`. To see the interface call in the compiled class after a Maven build, run:

```bash
javap -c -classpath target/classes com.example.checkout.CheckoutService
```

Find `invokeinterface` for `StockReservations.reserve`. The bytecode shows the type the service calls through. The configuration breakpoint shows how this deployment chooses the actual object.

**Key points**
- Spring resolves and constructs these dependencies at startup; application code calls stored references at request time.
- The interface call does not add a thread or require a proxy.
- Shared beans should not store data that belongs to an individual request.

## Keep Failures Honest

The most expensive mistake here is not putting a method in the wrong class. It is turning a dependency failure into a stock answer. If the warehouse receives the POST and the connection drops before the reply, checkout cannot tell whether the reservation exists. Telling the customer “Out of stock” is wrong. Retrying the reservation without a safety mechanism can be worse: the first attempt may already have set aside the stock.

```mermaid
flowchart TD
    Call["Reservation call"] --> Result["Observed result"]
    Result --> Success["Confirmed success"]
    Result --> Rejection["Documented stock rejection"]
    Result --> Failure["Unexpected response or no reply"]
    Success --> Reserved["Report reserved"]
    Rejection --> Unavailable["Report out of stock"]
    Failure --> Uncertain["Handle dependency failure"]
```
1. The Reservation call sends an operation that can change warehouse state. Checkout can only interpret the result it observes.
2. The Observed result is Confirmed success when the response matches the warehouse contract for a completed reservation. In that case, Report reserved is accurate.
3. The Observed result is Documented stock rejection when the response matches the agreed rejection case. In that case, Report out of stock is accurate.
4. The Observed result is Unexpected response or no reply when the client cannot interpret the response as either normal outcome. Handle dependency failure separately, and do not assume no stock was reserved just because the reply never arrived.

This is the wrong interpretation, shown as an extract from a catch clause rather than a replacement class:

```java
catch (org.springframework.web.client.RestClientException exception) {
    return Outcome.OUT_OF_STOCK; // Also hides connection failures and server errors.
}
```

The correct implementation checks the specific `409` contract and propagates other failures. In a deployed application, use an error handler at the web boundary to map known dependency failures to a customer-safe error and record what went wrong. The snippets do not define such a handler. If the warehouse starts using `409` for more than one issue, such as a duplicate reservation identifier, the status alone is no longer enough. Agree on a way to distinguish the cases, then update and test the translation.

Give the HTTP call finite wait limits. A connection timeout limits how long the client waits to establish a connection; a read timeout limits waiting for response data according to the underlying client. Neither should be assumed to cap the whole checkout operation. If requests arrive faster than slow warehouse calls finish, more request threads wait, and the outbound client may also run out of available connections. Then even checkout requests that would have succeeded quickly can queue behind slow ones. Extracting an interface does not change this capacity limit.

Do not enable automatic retries on the reservation simply because the HTTP call is now in its own class. An idempotent operation has the same intended effect when repeated as when performed once. If you need safe retries for this POST, the warehouse must support a reservation identifier or idempotency key that lets it recognize the same logical attempt and avoid applying the change twice. Deal with that contract before choosing a retry policy.

When the warehouse team proposes changing `409` to `422`, ask how clients and servers are deployed. Replacing one number with another is safe only if each checkout client receives responses it knows how to interpret. If a client can receive either code during the transition, support and test both documented meanings, provided they are unambiguous. Delete the old mapping once the old response is no longer possible. That work belongs in the warehouse implementation and its tests, not in checkout rules.

**Key points**
- A stock rejection and a failed reservation call mean different things.
- Set wait limits and account for both request threads and outbound connection capacity.
- Retry a state-changing call only when the receiver can prevent a duplicate effect.

## What Clean Code Is NOT

```mermaid
flowchart TD
    Need["Reason for the edit"] --> Rule["Change checkout policy"]
    Need --> Protocol["Change warehouse protocol"]
    Need --> Cleanup["Improve readability only"]
    Rule --> Service["Edit checkout service"]
    Protocol --> Adapter["Edit warehouse implementation"]
    Cleanup --> Local["Rename or simplify locally"]
```
1. Start with the Reason for the edit, not a target number of classes, methods, or interfaces.
2. If the reason is Change checkout policy, Edit checkout service. For a new quantity limit, this is where the decision about whether to attempt a reservation belongs.
3. If the reason is Change warehouse protocol, Edit warehouse implementation. For a new stock-rejection status, that is where HTTP is translated.
4. If the reason is Improve readability only, Rename or simplify locally. You may be able to make an operation clearer without changing how the application is wired.

### Not the Fewest Possible Dependencies

Checkout cannot reserve stock without using the warehouse, even if there are no warehouse imports in the service. The interface reduces the number of details checkout knows; it does not remove the dependency on warehouse behavior. An interface named `WarehouseHttpOperations` that exposes HTTP statuses and URLs would move an import without moving the knowledge. Look at the data and decisions that cross the call, not just the number of arrows in a diagram.

### Not a Class for Every Line

The outbound path, payload, and response mapping can stay in one implementation. Splitting three short pieces into three classes would make the protocol harder to read as a whole. Likewise, the two-outcome conversion in `CheckoutService` does not need another helper merely because it uses a `switch`. Extract a piece when it has a name that clarifies the caller or a reason to change independently.

### Not Pretty Formatting Instead of Clear Behavior

Formatting helps you read a line; it does not tell you whether repeating that line reserves stock twice. Method names, result names, and tests should let the reader predict what happens. Calling the operation `reserve` and expressing `OUT_OF_STOCK` separately from failure buys more clarity than renaming every small local variable or enforcing a fixed method length.

**Key points**
- An interface hides details only if its contract stops exposing them.
- Keep related protocol details together rather than scattering them across tiny classes.
- Prefer changes that make behavior easier to predict over cosmetic cleanup alone.

## Putting It All Together

You can now test the original question without starting Spring or the warehouse. A test double is a replacement dependency used by a test. `StockReservations` has one abstract method, so a Java lambda can supply the replacement directly. The first test makes an unwanted call fail immediately. The second tests checkout's handling of a normal stock rejection without inventing an HTTP response.

```java
package com.example.checkout;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.fail;

class CheckoutServiceTest {
    @Test
    void rejectsZeroQuantityWithoutContactingWarehouse() {
        StockReservations reservations = (sku, quantity) ->
                fail("Invalid quantity must not reach stock reservations");
        CheckoutService service = new CheckoutService(reservations);

        assertEquals(CheckoutService.Result.INVALID_QUANTITY, service.checkout("PEN-42", 0));
    }

    @Test
    void reportsStockRejectionAsACheckoutResult() {
        StockReservations reservations = (sku, quantity) ->
                StockReservations.Outcome.OUT_OF_STOCK;
        CheckoutService service = new CheckoutService(reservations);

        assertEquals(CheckoutService.Result.OUT_OF_STOCK, service.checkout("PEN-42", 2));
    }
}
```

The service tests cannot prove that a real warehouse `409` becomes `OUT_OF_STOCK`. Test that separately with a controlled HTTP endpoint: check that the implementation sends the expected path and JSON, then return confirmed success, the documented rejection, and a server error in separate cases. The error case should fail the call rather than return `OUT_OF_STOCK`. Keep a web test for the checkout API's own response statuses, because those are promises to a different caller.

```mermaid
flowchart LR
    Change["Warehouse changes rejection status"] --> Evidence["Update HTTP test"]
    Evidence --> Translate["Change warehouse mapping"]
    Translate --> Verify["Rerun warehouse HTTP tests"]
    Verify --> Policy["Run checkout policy tests"]
    Policy --> Web["Run checkout web tests"]
```
1. Warehouse changes rejection status describes the original incident: stock rejection will arrive with a new code.
2. Update HTTP test to capture the documented warehouse response with a controlled server. This test can fail for the precise reason you expect before you change the implementation.
3. Change warehouse mapping so the new response still produces `OUT_OF_STOCK`. Keep the old mapping only if the deployment plan requires it and the contract permits it. Rerun the warehouse HTTP tests to verify the new mapping and any retained compatibility case.
4. Run checkout policy tests to confirm that an invalid quantity still makes no call and that a stock rejection still produces the same checkout result. Neither test changes its inputs to mention the new warehouse status.
5. Run checkout web tests to confirm that customers still get the checkout API's promised response. A warehouse release is not, by itself, a reason to change that response.

Judge the design by that edit. A change to the warehouse protocol changes the warehouse mapping and its test. A change to the allowed quantity changes the service and its tests. A change to the customer's response changes the controller and its tests. Some new requirements will legitimately touch all three. The goal is not to force every change into one file; it is to make every touched file necessary.

**Key points**
- Test checkout decisions without network setup and test HTTP translation at the HTTP boundary.
- Keep external protocol changes out of checkout policy unless their meaning changes the policy.
- Measure the design by how easily you can find, make, and verify the next change.
