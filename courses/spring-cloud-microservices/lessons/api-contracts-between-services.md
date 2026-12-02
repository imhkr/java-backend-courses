# API Contracts Between Services

Checkout calls Inventory before it accepts an order. It asks whether three units of `SKU-42` are available. The first version of Inventory returns `{"sku":"SKU-42","available":true}`. Both services ship on the same day, and the call works.

A month later, Inventory renames `available` to `inStock`. Its own tests pass: they check the new response. Checkout still reads `available`, and its JSON reader rejects the response. Customers with items in stock now see a checkout failure.

The teams restore `available` and write down what it means. `true` means Inventory saw enough sellable units for the requested quantity when it answered. It does not mean those units were set aside. An unknown SKU gets `404`; a known SKU with too little stock still gets `200`, with `available: false`.

Now Inventory can add a field without waiting for Checkout to deploy. Checkout tests the old and new response shapes, and Inventory tests the response it actually sends over HTTP. The teams no longer have to infer what the other side promised by reading its code.

**An API contract is the agreement between a service and its callers about what requests it accepts, what responses it returns, and what those responses mean.**

## Decide What the Caller Can Rely On

Inventory is the **provider**: it receives the request and owns the answer. Checkout is a **consumer**: it sends the request and makes a decision from the answer. You need both perspectives. Inventory knows how stock is counted. Checkout knows which distinctions matter when a customer tries to buy something.

Start with the decision, not the fields. Checkout needs to distinguish “enough stock,” “not enough stock,” “we don't know this SKU,” and “we couldn't get an answer.” The first two are successful answers to the question. The third means the item is unknown to Inventory. The fourth is not an answer at all.

An **endpoint** is an HTTP method and path that a service exposes. Use `GET /v1/inventory/{sku}/availability?quantity=3` for this check. `{sku}` stands for a stock-keeping unit, the identifier Inventory uses for a sellable item. `quantity` is required and must be an integer from `1` to `99`. The `/v1` prefix identifies this version of the agreement, not the build of Inventory that answered.

A **status code** classifies an HTTP response. A **response body** carries its data; here, successful responses use JSON, with `application/json` as the media type that identifies the format. The diagram starts after Spring MVC selects this endpoint. For example, a request that accepts only `text/plain` can get `406 Not Acceptable` before the controller runs.

```mermaid
flowchart TD
    Request["Request matched to availability endpoint"] --> Quantity["Quantity valid?"]
    Quantity -->|"No"| Bad["400 Bad Request"]
    Quantity -->|"Yes"| Known["SKU known?"]
    Known -->|"No"| Missing["404 Not Found"]
    Known -->|"Yes"| Enough["Enough sellable units?"]
    Enough -->|"No"| Short["200 with available false"]
    Enough -->|"Yes"| InStock["200 with available true"]
```
1. A **Request matched to availability endpoint** has a SKU in the path. Its query string may or may not supply `quantity`.
2. **Quantity valid?** runs first. A missing, non-integer, or out-of-range quantity goes to **400 Bad Request**, without looking up stock.
3. A valid quantity reaches **SKU known?**. An unknown SKU goes to **404 Not Found**; Inventory cannot say how much of an item it does not recognize is available.
4. A known SKU reaches **Enough sellable units?**. Inventory compares the requested quantity with the count it sees at that moment.
5. An insufficient count produces **200 with available false**. A sufficient count produces **200 with available true**. Both are answers Checkout can use.

The `200` body has two required fields. `sku` is a string that echoes the requested SKU; `available` is a non-null JSON boolean. The provider sends no body for `400` or `404` in this example, and callers don't parse one. The diagram shows decisions made by the endpoint, not every failure an HTTP call can encounter. A server error or a connection failure must not be interpreted as `available: false`.

A valid request can produce a different answer a moment later. Another customer may buy the remaining units, or Inventory may receive a shipment. The contract deliberately promises an observation, not a reservation. If Checkout needs a guarantee, it needs an operation that sets stock aside, not a stronger interpretation of `true`.

**Key points**
- Start with the decisions the consumer needs to make.
- Treat insufficient stock, unknown SKU, and failed lookup as different outcomes.
- Document what a successful answer guarantees and what it does not.

## Build Both Sides of the Contract

Inventory is a Spring MVC application with `spring-boot-starter-webmvc`. MVC connects an incoming HTTP request to a Java method. Checkout uses `spring-boot-starter-restclient`; `RestClient` sends an HTTP request and reads its response on the calling thread. These are separate applications: each defines its own Java representation of the JSON. Neither needs the other's compiled classes.

Keep the example's stock counts in memory so you can see the contract without setting up a database. `SKU-42` has five sellable units. `SKU-17` is known but has zero. Leaving `SKU-99` out of the map is different from giving it a zero count.

```java
package com.example.inventory;

import java.util.Map;
import java.util.OptionalInt;
import org.springframework.stereotype.Service;

@Service
public class InventoryStock {

    private final Map<String, Integer> sellableUnits = Map.of(
            "SKU-42", 5,
            "SKU-17", 0
    );

    public OptionalInt findSellableUnits(String sku) {
        Integer count = sellableUnits.get(sku);
        return count == null ? OptionalInt.empty() : OptionalInt.of(count);
    }
}
```

The controller is the class that handles HTTP requests. Give it the stock service through its constructor. Use `ResponseEntity` to set the status and say explicitly when there is no response body. Bind the request parameters as text and require exactly one value under the literal `quantity` key. This lets the controller return an empty `400` for missing, repeated, or malformed input.

```java
package com.example.inventory;

import java.util.List;
import java.util.OptionalInt;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.util.MultiValueMap;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InventoryAvailabilityController {

    private final InventoryStock stock;

    public InventoryAvailabilityController(InventoryStock stock) {
        this.stock = stock;
    }

    @GetMapping(
            path = "/v1/inventory/{sku}/availability",
            produces = MediaType.APPLICATION_JSON_VALUE
    )
    public ResponseEntity<AvailabilityResponse> availability(
            @PathVariable("sku") String sku,
            @RequestParam MultiValueMap<String, String> parameters
    ) {
        List<String> quantities = parameters.get("quantity");
        if (quantities == null || quantities.size() != 1) {
            return ResponseEntity.badRequest().build();
        }

        int quantity;
        try {
            quantity = Integer.parseInt(quantities.getFirst());
        } catch (NumberFormatException invalidQuantity) {
            return ResponseEntity.badRequest().build();
        }
        if (quantity < 1 || quantity > 99) {
            return ResponseEntity.badRequest().build();
        }

        OptionalInt units = stock.findSellableUnits(sku);
        if (units.isEmpty()) {
            return ResponseEntity.notFound().build();
        }

        return ResponseEntity.ok(new AvailabilityResponse(
                sku, units.getAsInt() >= quantity
        ));
    }

    public record AvailabilityResponse(String sku, boolean available) {}
}
```

In Checkout's `application.yml`, `inventory.base-url` is an application-owned configuration key. Set it to the address of the running Inventory service. This example assumes Inventory is listening on port `8081` on the same machine.

```yaml
inventory:
  base-url: http://localhost:8081
```

The client decodes successful responses into its own record, a Java type whose components describe the data it carries. The important choice is `Boolean` rather than `boolean` at this boundary. The wrapper type lets the client check for a missing or null value without mistaking it for a negative answer. Unknown fields are allowed on this record; required fields are checked. Those are separate decisions.

```java
package com.example.checkout;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientResponseException;

@Component
public class InventoryAvailabilityClient {

    private final RestClient client;

    public InventoryAvailabilityClient(
            RestClient.Builder builder,
            @Value("${inventory.base-url}") String baseUrl
    ) {
        this.client = builder.baseUrl(baseUrl).build();
    }

    public Availability check(String sku, int quantity) {
        AvailabilityBody body;
        try {
            body = client.get()
                    .uri("/v1/inventory/{sku}/availability?quantity={quantity}",
                            sku, quantity)
                    .accept(MediaType.APPLICATION_JSON)
                    .retrieve()
                    .onStatus(status -> status.value() != 200 && !status.isError(),
                            (request, response) -> {
                                throw new IllegalStateException(
                                        "Unexpected availability status: " + response.getStatusCode());
                            })
                    .body(AvailabilityBody.class);
        } catch (RestClientResponseException responseFailure) {
            if (responseFailure.getStatusCode().value() == 404) {
                return Availability.UNKNOWN_SKU;
            }
            throw responseFailure;
        }

        // A missing required value is not an out-of-stock answer.
        if (body == null || !sku.equals(body.sku()) || body.available() == null) {
            throw new IllegalStateException("Invalid availability response for " + sku);
        }

        return body.available() ? Availability.AVAILABLE : Availability.INSUFFICIENT;
    }

    public enum Availability {
        AVAILABLE,
        INSUFFICIENT,
        UNKNOWN_SKU
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record AvailabilityBody(String sku, Boolean available) {}
}
```

```mermaid
flowchart LR
    Checkout["Checkout decision"] --> Client["Availability client"]
    Client -->|"GET with SKU and quantity"| MVC["Inventory MVC"]
    MVC -->|"Invoke with resolved arguments"| Controller["Inventory controller"]
    Controller -->|"Look up SKU"| Stock["Stock service"]
    Stock -->|"Count or absent"| Controller
    Controller -->|"Return ResponseEntity"| MVC
    MVC -->|"HTTP status and optional JSON"| Client
    Client -->|"Return result or propagate exception"| Checkout
```
1. **Checkout decision** calls **Availability client** with the customer's SKU and quantity.
2. **Availability client** expands those values into the path and query string and sends a **GET with SKU and quantity** to Inventory. **Inventory MVC** matches the request and invokes **Inventory controller**.
3. After validating the quantity, **Inventory controller** sends **Look up SKU** to **Stock service**. It does not query stock for invalid input.
4. **Stock service** sends **Count or absent** back to **Inventory controller**. A count of zero still means the SKU exists.
5. **Inventory controller** returns a `ResponseEntity`. **Inventory MVC** sets the response status and serializes the record for `200`. The two documented client errors have no body.
6. **Availability client** maps `404` to `UNKNOWN_SKU`, validates and translates the `200` body, and propagates other failures to **Checkout decision**.

This client assumes the `404` it receives for the endpoint means unknown SKU. That assumption belongs in the deployment contract too: if a router or mismatched rollout can also return `404` on this path, the client cannot tell the difference from status alone. In that environment, give the provider's unknown-SKU response a distinguishable, documented error body and verify it before returning `UNKNOWN_SKU`.

**Key points**
- Keep the Java types local to each service; the agreement crosses HTTP.
- Ignore unknown fields without accepting missing required values.
- Map only the failures whose meanings the provider actually guarantees.

## Under the Hood

The line `@GetMapping` doesn't handle a request by itself. It describes a mapping that Spring MVC builds at startup. The line `.body(AvailabilityBody.class)` runs later, on every call, and tells Checkout which Java type to build from the response bytes. Between those lines, two independently running applications exchange HTTP messages.

### What Startup Builds

In Inventory, Spring creates the controller and injects `InventoryStock`. `RequestMappingHandlerMapping` examines controller methods and registers the availability method. It associates a `RequestMappingInfo`, which describes conditions such as the HTTP method and path, with a `HandlerMethod`, which represents the controller bean and Java method. That registry is why MVC does not need to scan controllers again for every request.

`RequestMappingHandlerAdapter` is the MVC component that invokes an annotated controller method. It has argument resolvers, which turn request values into method arguments, and return value handlers, which turn method results into responses. Its HTTP message converters bridge Java values and body bytes. With Jackson 3 configured for JSON, `JacksonJsonHttpMessageConverter` performs that conversion using Jackson's `JsonMapper`.

In Checkout, the constructor builds a `RestClient` from Boot's configured builder. That sets up reusable client configuration, including the base URL and message converters. It does not call Inventory or verify that the endpoint exists. Each call to `check` still needs a request, a response, and, for a successful response, a new decoded body.

### What Happens on a Call

```mermaid
sequenceDiagram
    participant Client as Checkout client
    participant Container as Servlet container
    participant Dispatch as DispatcherServlet
    participant Mapping as Handler mapping
    participant Adapter as Handler adapter
    participant Control as Inventory controller
    participant Processor as HttpEntityMethodProcessor
    participant JSON as JSON converter
    Client->>Container: Execute GET with SKU and quantity
    Container->>Dispatch: Dispatch servlet request
    Dispatch->>Mapping: Match registered request conditions
    Mapping-->>Dispatch: Return handler execution chain
    Dispatch->>Adapter: Handle selected controller method
    Adapter->>Control: Invoke with resolved SKU and parameter map
    Control-->>Adapter: Return ResponseEntity with 200 and record
    Adapter->>Processor: Handle ResponseEntity
    Processor->>Container: Set response status
    Processor->>JSON: Write record as JSON
    JSON->>Container: Write JSON to servlet response
    JSON-->>Processor: Serialization complete
    Processor->>Container: Flush servlet response
    Note over Container,Dispatch: Response can be sent before dispatch returns
    Container-->>Client: HTTP status and JSON body
    Client->>Client: Handle status, decode body, then check fields
```
1. In **Checkout client**, `RestClient` uses its request factory to create the underlying request, then executes the request. Inventory's **Servlet container** receives it and dispatches it to **DispatcherServlet**.
2. **DispatcherServlet** asks its handler mappings to match the request. `RequestMappingHandlerMapping` checks the registered conditions, exposes the captured SKU as a request attribute for argument resolution, and returns the handler execution chain.
3. **DispatcherServlet** delegates to the **Handler adapter**. The adapter invokes the annotated Java method; the dispatcher does not bind its arguments.
4. The **Handler adapter** uses `PathVariableMethodArgumentResolver` for the SKU and `RequestParamMapMethodArgumentResolver` for the unnamed `@RequestParam` map. **Inventory controller** validates and parses the literal `quantity` entry before asking the stock service for the count.
5. On the successful path shown, **Inventory controller** returns a `ResponseEntity` containing `200` and the record. On the `400` and `404` paths it returns an entity with no body.
6. **HttpEntityMethodProcessor**, the return value handler, sets the status and uses MVC's message-converter machinery to select the **JSON converter** for the success body. The client accepts `application/json`, which the endpoint declares.
7. The **JSON converter** writes the record's components into the servlet response. **HttpEntityMethodProcessor** flushes the response, and MVC does not render a view.
8. The **Servlet container** sends the HTTP status and JSON bytes. It can start sending during the write or flush, before **DispatcherServlet** returns. Neither Java record travels over the network.
9. In **Checkout client**, the terminal `.body(...)` call runs the response specification's status handlers before success-body conversion. For `200`, a message converter decodes Checkout's record, and the client checks its required values. An error such as `404` goes through status handling instead of the success decoder.

There is no shared object or call stack across the network. Inventory handles this endpoint on a servlet request thread because the controller does ordinary synchronous work. Checkout's calling thread waits for the response instead of moving on to another checkout step. Some HTTP implementations use other threads internally; that does not make the call to `check` non-blocking. If Inventory slows down, more Checkout requests can remain in progress at once, even if Checkout's own code has not changed.

### See It Yourself

Call the running provider directly. Ask for three units, then six, then an unknown SKU. Look at the status line, not just the JSON.

```bash
curl -i -H 'Accept: application/json' \
  'http://localhost:8081/v1/inventory/SKU-42/availability?quantity=3'

curl -i -H 'Accept: application/json' \
  'http://localhost:8081/v1/inventory/SKU-42/availability?quantity=6'

curl -i -H 'Accept: application/json' \
  'http://localhost:8081/v1/inventory/SKU-99/availability?quantity=3'
```

With the sample counts, the first call returns `200` with `available: true`, the second returns `200` with `available: false`, and the third returns `404` with no body. Set breakpoints at `DispatcherServlet.doDispatch`, `HttpEntityMethodProcessor.handleReturnValue`, and the validation in `InventoryAvailabilityClient.check`. Trigger the call from Checkout to hit all three. Trigger it with `curl` to see just Inventory's side. The return value handler still runs for a `404`, but there is no record to serialize.

**Key points**
- MVC registers mappings and configures invocation support at startup.
- On each request, MVC matches the route, resolves arguments, invokes the method, and writes the response.
- An HTTP boundary carries bytes and status codes, not Java objects or a shared call stack.

## Change the API Without Breaking Callers

A change is **backward compatible** here if existing callers can continue to send their old requests and make the same decisions from the responses. Adding a field is compatible only if those callers can ignore it. Renaming a required field is not compatible just because the replacement has the same type.

Consider two possible responses to the same request. This is the wrong change for `/v1`:

```json
{"sku":"SKU-42","inStock":true}
```

This revision preserves the required fields and adds information:

```json
{"sku":"SKU-42","available":true,"sellableUnits":5}
```

Checkout's reader accepts the second response. That does not mean every consumer will: a consumer that rejects unknown fields needs to be accounted for before the rollout. If a newer Checkout starts to use `sellableUnits`, it also has to decide what to do when an older Inventory instance omits it. If Checkout cannot make a correct decision without the new field, deploy providers that supply it before deploying callers that require it.

There is another way the rename can fail. A primitive boolean cannot represent “not supplied.” A reader that allows a missing primitive to default and ignores unknown fields can turn the renamed payload into a valid-looking `false`. This Java type shows the wrong shape for the reader, independent of which defaults your mapper is configured to use:

```java
package com.example.checkout;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

@JsonIgnoreProperties(ignoreUnknown = true)
public record UnsafeAvailabilityBody(
        String sku,
        boolean available // Cannot distinguish a missing flag from false.
) {}
```

The safe reader earlier uses `Boolean` plus a required-value check. Tolerating extra data does not mean guessing at incomplete data. Test the renamed payload specifically: reject it instead of reporting that stock is insufficient. This matters even when a stricter mapper rejects it first, because the contract is about the caller's outcome, not which line detects the error.

```mermaid
flowchart TD
    Change["Proposed change"] --> Preserve["Old requests and meanings preserved?"]
    Preserve -->|"No"| Version["Keep v1 and introduce v2"]
    Preserve -->|"Yes"| Test["Test deployed caller versions"]
    Test -->|"Pass"| Add["Release compatible change"]
    Test -->|"Fail"| Revise["Revise change or migrate callers"]
```
1. **Proposed change** can be a new field, a removed field, a changed status, or a change in what a value means.
2. **Old requests and meanings preserved?** asks whether the existing interactions still work as promised. A required rename or a new meaning for `available` fails this check.
3. If the answer is no, **Keep v1 and introduce v2** lets callers move separately. Continue operating `v1` until its consumers have migrated.
4. If the answer is yes, **Test deployed caller versions** checks real reader behavior rather than assuming every consumer ignores extra fields or accepts the same values.
5. Passing tests support **Release compatible change**. A failure leads to **Revise change or migrate callers**, because even a change that looks additive on paper can break a deployed reader.

Compatibility also applies to time. A **timeout** is how long a caller waits for a specified part of an operation before giving up. Configure finite connection and response waits for the actual HTTP client you deploy, and fit the call within the time Checkout can spend on the customer request. The example intentionally doesn't choose production values: they depend on your end-to-end deadline and the behavior of your client implementation.

If Inventory becomes slow, waiting checkouts hold request resources longer. Once enough requests are waiting, further work can queue, run out of capacity, or fail before reaching Inventory. Adding repeated attempts to every timeout makes the busy provider do more work. Decide explicitly whether Checkout can pause the purchase or display a temporary error when no current answer is available. Do not turn a timeout into sold-out stock, and do not replace a missing answer with `true`.

**Key points**
- Compatibility protects existing decisions, not just field types.
- Run old and new versions side by side in your tests before relying on additive changes.
- Bound how long a caller waits, and keep operational failures distinct from business answers.

## What an API Contract Is NOT

```mermaid
flowchart TD
    Contract["Availability API contract"] -->|"Describes what crosses"| Wire["HTTP boundary"]
    Contract -->|"Omits private details of"| Internals["Provider implementation"]
    Contract -->|"Goes beyond"| Format["Data-shape schema"]
    Contract -->|"Does not promise"| Reservation["Stock reservation"]
```
1. The **Availability API contract** describes what crosses the **HTTP boundary**: request inputs, response statuses and bodies, and the decisions those responses support.
2. It omits private details of **Provider implementation**, such as whether the counts come from a map or a database.
3. It goes beyond a **Data-shape schema**: knowing a field is a boolean does not tell Checkout what Inventory promises by setting it to `true`.
4. It promises only the check, not a **Stock reservation**, which would hold units so another purchase cannot consume them first.

### Not a Shared Java Model

A shared record library can save typing, but it does not ensure that two running processes use the same version. If Checkout imports Inventory's internal stock model, a refactor can turn into a coordinated release for no customer-facing reason. Keep the boundary small and let each side choose how to represent it internally. A generated client can still be useful for a larger API; the generated code consumes the contract rather than replacing it.

### Not Just a Schema

A schema can give reviewers precise names, types, required fields, and allowed values. It does not tell Checkout whether `404` means the SKU is unknown, the route is absent, or an intermediary refused to identify the resource. Write the domain meaning down and test it at the boundary. For an API with many endpoints and consumers, a machine-readable specification is worth maintaining, but don't mistake a schema diff for a review of behavior.

### Not a Reservation

Even a correctly formatted `200` with `available: true` does not set stock aside. Two callers can both see that the last unit is available. Both responses can be correct at the instant they are produced, even though only one order can have that unit. Use this endpoint when an observation is enough. When a decision requires ownership of stock, design a separate operation that changes provider state and states the guarantee it makes.

**Key points**
- Shared code is not proof that running services agree.
- A schema describes structure; callers also need documented meaning.
- A check does not reserve anything.

## Putting It All Together

Test the boundary before you ship either service. A **provider test** sends an HTTP-shaped request to Inventory's MVC layer and checks what the provider writes. A **consumer test** supplies a representative HTTP response to Checkout's client and checks the decision it returns. The first catches changes to routing, status, or serialization. The second catches changes to decoding and interpretation. Neither alone proves that independently deployed versions match.

This provider test uses `spring-boot-starter-webmvc-test`. `@WebMvcTest` starts the MVC parts needed for the controller, and `@MockitoBean` supplies a fake stock service so the test controls the counts. `MockMvcTester` makes requests through MVC without opening a listening port. Assert the JSON shape independently of the controller's response record; otherwise a renamed record component could change both the provider and the test's expected value.

```java
package com.example.inventory;

import java.util.OptionalInt;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.when;

@WebMvcTest(InventoryAvailabilityController.class)
class InventoryAvailabilityContractTest {

    @Autowired
    private MockMvcTester mvc;

    @MockitoBean
    private InventoryStock stock;

    @Test
    void knownSkuWithTooLittleStockReturnsFalse() {
        when(stock.findSellableUnits("SKU-42")).thenReturn(OptionalInt.of(2));

        var response = mvc.get().uri("/v1/inventory/SKU-42/availability?quantity=3");

        assertThat(response).hasStatusOk()
                .bodyJson()
                .isLenientlyEqualTo("""
                        {"sku":"SKU-42","available":false}
                        """);
    }

    @Test
    void unknownSkuReturnsNotFound() {
        when(stock.findSellableUnits("SKU-99")).thenReturn(OptionalInt.empty());

        var response = mvc.get().uri("/v1/inventory/SKU-99/availability?quantity=3");

        assertThat(response).hasStatus(404).hasBodyTextEqualTo("");
    }
}
```

The JSON comparison permits extra fields while requiring `sku` and the boolean `available` in the expected response. Extend coverage to `true` and invalid quantities, including a missing quantity. On Checkout's side, keep literal responses for the old body, the additive body, the renamed body, and a `404`. Assert that the first two produce the same result, the third fails, and the fourth produces `UNKNOWN_SKU`. Include a server error so a future broad catch cannot quietly convert every failure to insufficient stock.

```mermaid
flowchart LR
    Promise["Written promise"] --> Provider["Provider test"]
    Promise --> Consumer["Consumer test"]
    Provider --> Rollout["Mixed-version check"]
    Consumer --> Rollout
    Rollout --> Watch["Watch after release"]
```
1. **Written promise** states which requests are legal, which outcomes are possible, and how Checkout must interpret them.
2. **Provider test** takes its expected statuses and JSON from that promise and verifies the MVC response rather than the record in isolation.
3. **Consumer test** takes representative responses from the same promise and verifies how Checkout translates them into results or exceptions.
4. Both tests feed **Mixed-version check**. Try old Checkout with new Inventory, and new Checkout with old Inventory if that pairing can occur during rollout or rollback.
5. After the mixed-version check, **Watch after release** means comparing normal stock decisions with counts of unexpected statuses, invalid bodies, and timeouts. A rise in invalid responses after a release should be visible as a contract problem, not hidden as a rise in sold-out items.

The contract is small enough to read in a few minutes: a request, a short list of outcomes, and the meaning of a positive answer. That's what lets Inventory change its implementation and Checkout change its workflow without coordinating every deployment. When the customer decision changes, revise the promise first, then the code and tests on both sides.

**Key points**
- Assert what the provider sends and what the consumer decides.
- Verify the version pairs that can meet during rollout or rollback.
- Monitor contract failures separately from normal business outcomes.
