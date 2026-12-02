# What Happens When You Call an API

You are writing the checkout page for a bookstore. Before the customer places an order, the page needs to show whether the warehouse has a copy of `BK-42`. The checkout application does not own that information. The inventory application does.

You could copy the inventory database into checkout, but then checkout would have to decide how recent its copy must be. Instead, let checkout ask inventory a specific question: “How many copies of `BK-42` are available?”

On your laptop, inventory answers with `{"sku":"BK-42","available":7}`. The next day, checkout runs on a different machine. The Java code still asks the same question, but now it needs an address that reaches inventory from that machine. An address that worked on your laptop may no longer work.

Then inventory takes too long to answer. Checkout must distinguish “we know there are zero copies” from “we could not find out.” If both become zero, a network problem looks like a sold-out warehouse.

**An HTTP API call is an exchange in which one program sends a request using HTTP, the web’s request-and-response protocol, and another program returns a response that reports the outcome.**

## The Question on the Wire

The program that sends the request is the *client*. The program that accepts it is the *server*. These are roles in one exchange, not permanent labels: checkout is a server when it answers the browser, and a client when it calls inventory.

An *API*, or application programming interface, is a contract that tells another program what it can ask for and how to interpret the answer. HTTP provides the message format and shared meanings, such as how to report success. The inventory API supplies the business rules: what a SKU identifies, what `available` counts, and what it means when no record exists.

```mermaid
flowchart LR
    A["Checkout"] -->|"Ask for BK-42"| B["Inventory"]
    B -->|"Look up BK-42"| C["Stock records"]
    C -->|"Return count 7"| B
    B -->|"Return 200 and stock data"| A
```
1. **Checkout** asks **Inventory** for `BK-42`. It needs the stock count, not direct access to inventory’s storage.
2. **Inventory** looks up `BK-42` in **Stock records**, the information it owns and uses to answer the question.
3. **Stock records** return the count `7` to **Inventory**. In this lesson, those records are held in memory so there is no database to set up.
4. **Inventory** sends **Checkout** a response with status `200` and the stock data. The status reports success; the data contains the answer.

Consider the URL `http://localhost:8080/api/stock/BK-42`. A URL is an address for the operation you want to call. The `http` scheme selects plain HTTP. The host `localhost` names the client’s own machine. The port `8080` selects a listening service on that machine. The path `/api/stock/BK-42` identifies what to ask that service for. A port is a number used to direct incoming network traffic to the right listener; a path is read by the application after the traffic arrives.

The client also chooses an HTTP *method*, a word that describes what it wants to do. Here, `GET` asks for information without requesting a change to stock. A *header* is a named field carrying extra information about the message. The `Accept` request header tells inventory which response format checkout can read. This `GET` does not need a request *body*, the part of the message that carries data.

```http
GET /api/stock/BK-42 HTTP/1.1
Host: localhost:8080
Accept: application/json

```

The response has a numeric *status code* and can have headers and a body. `200` means the request succeeded. `Content-Type` identifies the format of the body that was actually sent. The example uses JSON, a text format that represents values such as strings, numbers, and named fields.

```http
HTTP/1.1 200 OK
Content-Type: application/json

{"sku":"BK-42","available":7}
```

This is an abbreviated HTTP/1.1 example. A real response also needs a way for the client to tell where the body ends; the server handles those message details. You do not build the response by concatenating these lines in Java.

A known SKU with zero copies returns `200` and `"available":0`. An unknown SKU returns `404` under this API’s contract. If checkout never receives an HTTP response because the connection could not be established, there is no status code from inventory. These are different facts, even if none lets checkout promise the customer a copy.

**Key points**
- The URL selects where to send the request and which path to ask for; the method says what to do.
- The status describes the HTTP outcome; the body carries application data.
- Zero stock, an unknown SKU, and an unavailable service are different results.

## Build Both Ends

Use one Spring Boot project for the inventory server and the checkout client example. Add the `spring-boot-starter-webmvc` and `spring-boot-starter-restclient` dependencies under `org.springframework.boot`, and use Spring Boot `4.2.0` to manage their versions. Keep the Java types in the same `com.example.inventory` package, with each public type in its own file. The checkout client is a callable class, not another web route.

```mermaid
flowchart LR
    A["StockClient"] -->|"Send GET"| B["StockController"]
    B -->|"Find SKU"| C["StockCatalog"]
    C -->|"Return record or no match"| B
    B -->|"Send 200 or 404"| A
```
1. **StockClient** sends a `GET` request over HTTP. The arrow crosses a network boundary; it is not a Java method call to **StockController**.
2. **StockController** asks **StockCatalog** to find the SKU. This arrow is an ordinary Java method call inside the inventory process.
3. **StockCatalog** returns a record or reports no match. It does not decide what HTTP status to send.
4. **StockController** chooses `200` for a record or `404` for no match. Spring turns that choice into the response received by **StockClient**.

Start with the data both sides understand. A Java *record* is a compact declaration for a data value. Here the response has just two components: a SKU, the inventory identifier for a book, and the number available.

```java
package com.example.inventory;

public record StockResponse(String sku, int available) {
}
```

`StockCatalog` owns the lookup. Spring creates one instance because the class is marked `@Service`. The sample records are immutable, so requests can read them without coordinating writes.

```java
package com.example.inventory;

import java.util.Map;
import java.util.Optional;

import org.springframework.stereotype.Service;

@Service
public class StockCatalog {

    private final Map<String, Integer> quantities = Map.of(
            "BK-42", 7,
            "BK-43", 0
    );

    public Optional<StockResponse> find(String sku) {
        return Optional.ofNullable(quantities.get(sku))
                .map(quantity -> new StockResponse(sku, quantity));
    }
}
```

A *controller* is the part of the application that handles HTTP requests. `@RestController` marks the class as a controller whose return values are written to the response. `@GetMapping` pairs `GET` with a path pattern. The `{sku}` part is a *path variable*: Spring takes that part of the incoming path and passes it to the method. Constructor injection gives the controller its `StockCatalog` when Spring creates it.

```java
package com.example.inventory;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class StockController {

    private final StockCatalog catalog;

    public StockController(StockCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping("/api/stock/{sku}")
    public ResponseEntity<StockResponse> getStock(@PathVariable("sku") String sku) {
        return ResponseEntity.of(catalog.find(sku)); // A missing record becomes 404.
    }
}
```

`ResponseEntity` lets the method specify the status and body together. Its `of` method returns `200` with the value when the `Optional` contains a record and `404` with no body when it is empty. Compare `BK-43` with `BK-99`: the first exists and has zero stock; the second has no record.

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

Put the listening port in `src/main/resources/application.yml`. This setting belongs to inventory. It does not tell checkout how to reach inventory from a different machine.

```yaml
server:
  port: 8080
```

Start `InventoryApplication` and use `curl`, a command-line HTTP client. The `-i` option includes the response status and headers, not just the body. These examples assume your shell is running on the same machine as inventory.

```bash
curl -i -H 'Accept: application/json' http://localhost:8080/api/stock/BK-42
curl -i -H 'Accept: application/json' http://localhost:8080/api/stock/BK-43
curl -i -H 'Accept: application/json' http://localhost:8080/api/stock/BK-99
```

Java code can ask the same question with Spring’s `RestClient`, a synchronous HTTP client. *Synchronous* means the calling thread waits for the result. Give this class a configured `RestClient` through its constructor; the last section shows how to build that client. The method uses a URL template so the SKU is supplied as a path value rather than being concatenated into the URL.

```java
package com.example.inventory;

import java.util.Objects;

import org.springframework.http.MediaType;
import org.springframework.web.client.RestClient;

public class StockClient {

    private final RestClient restClient;

    public StockClient(RestClient restClient) {
        this.restClient = restClient;
    }

    public StockResponse fetch(String sku) {
        StockResponse stock = restClient.get()
                .uri("/api/stock/{sku}", sku)
                .accept(MediaType.APPLICATION_JSON)
                .retrieve()
                .body(StockResponse.class);

        return Objects.requireNonNull(stock, "Inventory returned no stock body");
    }
}
```

`get()`, `uri(...)`, and `accept(...)` describe the request. `retrieve()` sets up how to handle the response; `body(StockResponse.class)` drives the exchange and asks Spring to read a successful body as a Java record. By default, `retrieve()` treats HTTP `4xx` and `5xx` statuses as errors rather than trying to read them as stock data. A successful response with no body is also unusable for this method, which is why the code checks for it.

**Key points**
- The controller translates between HTTP and an ordinary Java lookup.
- Test both known zero stock and unknown stock; a happy-path test cannot distinguish them.
- Building a request description is not the same as sending the request and reading the result.

## Under the Hood

The short `fetch` method crosses two separate Java programs in a real deployment. To follow it, separate what the server prepares once at startup from the work both sides do every time checkout calls.

### Before the First Request

`SpringApplication.run(...)` starts the application context, the container that creates and connects Spring-managed objects. Spring discovers `StockCatalog` and `StockController`, creates the catalog, and passes it to the controller’s constructor. The stock map is built at this point, not on the first request for `BK-42`.

Spring MVC is the framework that connects servlet requests to controller methods. A *servlet* is a Java component that receives requests from a web server. MVC’s main servlet is `DispatcherServlet`. The MVC object that examines `@GetMapping` is `RequestMappingHandlerMapping`. At startup, it registers request conditions and their target methods: in this case, `GET` plus `/api/stock/{sku}` points to `StockController.getStock`. That registry makes incoming requests a lookup and matching problem rather than a fresh scan of all controller classes.

For this servlet application, Spring Boot creates embedded Tomcat during `onRefresh()`. It removes Tomcat’s connectors during that early setup. A *connector* is the part of Tomcat that listens for traffic and connects it to request processing. The port opens when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after the ordinary eagerly created singleton objects have been built. Tomcat existing in memory and port `8080` accepting connections are separate events.

### From the Java Call to the Java Result

The diagram follows a successful call with the client configured in the last section. It assumes a fresh HTTP/1.1 connection. A later call can reuse a connection instead of opening another one.

```mermaid
sequenceDiagram
    participant C as Client
    participant T as Tomcat
    participant M as MVC
    participant H as Controller
    participant S as Catalog
    C->>T: Open TCP connection
    C->>T: Send GET and headers
    T->>M: Pass servlet request
    M->>H: Invoke getStock with SKU
    H->>S: Find BK-42
    S-->>H: Return Optional containing the stock record
    H-->>M: Return 200 and record
    M-->>T: Write status and JSON
    T-->>C: Send HTTP response
```
1. **Client** opens a TCP connection to **Tomcat** after resolving the host to a network address. TCP is the transport that gives both ends an ordered stream of bytes. The connection goes to port `8080`; the path is not involved in opening it.
2. **Client** sends the `GET` request and its headers to **Tomcat** over that stream. Inventory can now learn which SKU checkout asked about.
3. **Tomcat** parses the HTTP message and passes a servlet request to **MVC**. The request exposes the method, path, and headers as Java values so the application does not parse raw HTTP itself.
4. **MVC** finds the registered route, extracts `BK-42` from `{sku}`, and invokes **Controller** with that string. The controller does not need to split the URL by hand.
5. **Controller** asks **Catalog** to find `BK-42`. This is the business lookup, not another network hop.
6. **Catalog** reads its map and returns an `Optional` containing a `StockResponse` to **Controller**. The record says `7`; it has no HTTP status yet.
7. **Controller** returns a `ResponseEntity` with `200` and the record to **MVC**, making the HTTP outcome explicit.
8. **MVC** writes the status and converts the record to JSON through the servlet response supplied by **Tomcat**. That conversion makes the result usable by clients that do not run Java.
9. **Tomcat** sends the HTTP response to **Client**. The client checks the status, reads the JSON body, and constructs its own `StockResponse` record.

On the client side, `RestClient` hands the request to a `ClientHttpRequestFactory`, the Spring interface for creating an executable HTTP request. The example later selects `JdkClientHttpRequestFactory`, which uses `java.net.http.HttpClient`. The JDK client handles connections and protocol details. If it has no suitable connection to reuse, reaching the destination requires resolving the host and establishing a new connection. With an `https` URL, setting up a new secure connection also involves TLS, the protocol that protects HTTP traffic in transit. The local `http` example skips that step and is not a production security configuration.

On the server side, Tomcat’s connector handles network I/O and dispatches servlet work to a request-processing thread. That thread is not the checkout thread. `DispatcherServlet` asks its handler mappings for a match. Here `RequestMappingHandlerMapping` matches the method and path, and `RequestMappingHandlerAdapter` prepares the method arguments and invokes the controller. A request can reach Tomcat and still fail to match an MVC route. A `404` alone therefore does not prove that `StockCatalog` ran.

When the controller returns, MVC’s `HttpEntityMethodProcessor` handles the `ResponseEntity`. It applies the status and delegates body writing to an `HttpMessageConverter`, an object that converts between a Java value and an HTTP body. MVC considers the client’s `Accept` header and the formats it can produce. With the JSON support in this project, Jackson 3 writes the stock fields as JSON. On the other side, `RestClient` uses a message converter to read the JSON into the requested Java type.

The server’s object never crosses the network. Two processes can use classes with the same name, but there is no shared Java reference between them. The exchange works because both sides agree on the meaning of the bytes. Renaming a Java class without changing the JSON need not break checkout; changing a field name in the JSON can.

The waiting is also asymmetric. Checkout’s calling thread waits for `fetch` to finish, even if the HTTP implementation does some work on other threads. In this synchronous server example, the Tomcat request-processing thread runs the controller and catalog code for that request. The map lookup is short. Replace it with a slow database query and the server thread now waits for that query, while checkout still waits for inventory.

### See It Yourself

Add this top-level `logging` block alongside `server` in `application.yml`. It enables trace logging for the route registry and for dispatching. Use it locally; trace logging is too noisy to leave enabled merely to count calls.

```yaml
logging:
  level:
    org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping: TRACE
    org.springframework.web.servlet.DispatcherServlet: TRACE
```

Set a breakpoint in `StockController.getStock`. Restart inventory and run the following commands from another terminal. The first request should reach the breakpoint with `sku` set to `BK-42`. The second reaches the same method with `BK-99` and eventually returns `404`. The third also returns `404` in this sample, but does not enter `getStock`: the path lacks the final segment needed by the mapping. Resume the debugger after each stop so the waiting client can continue.

```bash
curl -v -H 'Accept: application/json' http://localhost:8080/api/stock/BK-42
curl -i http://localhost:8080/api/stock/BK-99
curl -i http://localhost:8080/api/stock
```

`curl -v` shows the exchange from the client’s perspective. The breakpoint shows whether the request reached your application method. Use the two together: one tells you what traveled over HTTP; the other tells you which code executed.

**Key points**
- Startup builds the application objects and route registry; each request uses them.
- Tomcat accepts and parses HTTP, while Spring MVC selects and invokes the Java handler.
- JSON crosses the network, not a Java object or a shared reference.
- A `404` can occur before your controller runs or be an answer your controller deliberately returns.

## When Calls Fail Under Load

Suppose inventory starts taking several seconds per request. Checkout has not changed, but each customer waiting for inventory now occupies checkout resources for longer. More customers arrive while the earlier calls are still open. Work can queue, and customers can wait even before their own inventory lookup begins.

A *timeout* sets a limit on some part of a wait. A connection timeout and a request read timeout address different situations: trouble establishing a connection and trouble getting a response. Neither label, by itself, promises a hard time budget for everything the customer does. Queueing, repeated attempts, and other checkout work also consume time.

```mermaid
flowchart TD
    A["Inventory call"] --> B{"HTTP response received?"}
    B -->|"Yes"| C{"Which status?"}
    B -->|"No"| D["Call failed without a response"]
    C -->|"200"| E["Read count, including zero"]
    C -->|"404 for unknown SKU"| F["Report unknown SKU"]
    C -->|"5xx"| G["Report service failure"]
```
1. **Inventory call** begins a request for stock. Checkout still has to classify the result before it decides what to tell the customer.
2. **HTTP response received?** separates an HTTP answer from a failure to obtain one. If no response arrives, follow **Call failed without a response**; a refused connection or a timeout before any response leaves checkout without an inventory status.
3. If a response arrives, **Which status?** asks what the server or an intermediary reported. The branches show the outcomes this example focuses on, not every possible HTTP status.
4. A `200` leads to **Read count, including zero**. Zero is a valid stock value. If the body is missing or unreadable, checkout has a response but still does not have a valid stock answer.
5. A `404` for a confirmed stock lookup leads to **Report unknown SKU**. That interpretation assumes checkout has the correct URL and is talking to the intended API.
6. A `5xx` leads to **Report service failure**. The status reports a server-side failure somewhere in the exchange; it says nothing about the number of copies.

The wrong shortcut is to turn `RestClientException`s into a zero count. This code disguises HTTP and transport errors as a plausible business result, while other failures, such as the null check rejecting an empty body, still propagate.

```java
package com.example.inventory;

import org.springframework.web.client.RestClientException;

public class ZeroOnFailureStockClient {

    private final StockClient client;

    public ZeroOnFailureStockClient(StockClient client) {
        this.client = client;
    }

    public StockResponse fetch(String sku) {
        try {
            return client.fetch(sku);
        } catch (RestClientException failure) {
            return new StockResponse(sku, 0); // Wrong: failure is not a stock count.
        }
    }
}
```

A better starting point is to preserve failure and give it a meaning at the boundary where checkout makes a decision. Here a `404` on the agreed inventory route becomes an empty result. A timeout, `5xx`, or unreadable response does not become an empty result or a stock count; it propagates so checkout can report that it could not verify stock.

```java
package com.example.inventory;

import java.util.Optional;

import org.springframework.web.client.HttpClientErrorException;

public class CheckoutStockLookup {

    private final StockClient client;

    public CheckoutStockLookup(StockClient client) {
        this.client = client;
    }

    public Optional<StockResponse> findKnownStock(String sku) {
        try {
            return Optional.of(client.fetch(sku));
        } catch (HttpClientErrorException.NotFound unknownSku) {
            return Optional.empty(); // Only the agreed 404 outcome means no record.
        }
    }
}
```

That translation trades detail for a simpler checkout interface. If checkout sends `/api/stocks/BK-42` by mistake, it can also receive `404`. Test the configured route with a known SKU in the deployed environment. If the client must distinguish a missing record from a missing route on the basis of the response alone, the inventory contract needs a more specific, machine-readable error than an empty `404`.

A *retry* sends another request after a failure. A short retry may help with a transient connection problem on this `GET`, but it also generates more work for a service that may already be overloaded. Retrying an unknown SKU does not fix it. Retrying an operation that creates an order is more dangerous: the server may have saved the order before the reply was lost. For this first checkout flow, start with bounded waits and no application retries. Add retries only when you know which failures they address and how much of the caller’s time they can use.

**Key points**
- A slow dependency can tie up checkout resources even when checkout’s own code is fast.
- Use timeouts to bound specific waits, and account for the full customer wait separately.
- Keep transport errors, HTTP errors, unreadable bodies, and valid zero counts distinct.
- A retry adds work and cannot tell you whether the first attempt took effect.

## What an API Call Is NOT

```mermaid
flowchart LR
    A["Stock response"] --> B["Serialized data, not a Java reference"]
    A --> C["Answer at lookup time, not a hold"]
    A --> D["One response message, not a page load"]
```
1. **Stock response** is the HTTP answer checkout received from inventory. It has a narrower meaning than the whole checkout operation.
2. **Serialized data, not a Java reference** means inventory converted its result into bytes, and checkout interpreted those bytes independently.
3. **Answer at lookup time, not a hold** means that receiving a count does not set aside any copies. Other customers can place orders after the lookup.
4. **One response message, not a page load** means the stock response is one message in the HTTP exchange. A Java program can use the result directly without loading or rendering a page.

### A Local Method Call

`catalog.find(sku)` runs inside one Java process. If it returns, the caller has its Java result. `client.fetch(sku)` looks similarly simple, but depends on a different process, a network path, and compatible message formats. The server can finish its work while the client fails to receive the answer. Treating the two calls alike hides the fault you most need to diagnose.

### A Stock Reservation

A `200` with `available:7` answers the stock question. It does not promise seven copies will still be available when checkout places an order. If checkout needs to hold a copy, inventory must offer a separate operation with an explicit reservation rule. A faster `GET` does not supply that guarantee.

### A Web Page Load

A browser might make several HTTP requests while opening one page: one for the page itself and others for scripts, images, or API data. This lesson follows just one request and its response. Neither checkout’s Java client nor `curl` needs to render a page to read the result.

**Key points**
- A method-shaped client interface does not remove network failure.
- HTTP success says the requested operation succeeded, not that a different operation happened.
- One API call is an exchange; a page load can contain many exchanges.

## Putting It All Together

Here is a runnable caller that uses the `StockClient` and `CheckoutStockLookup` from the lesson. It runs in a separate Java process while the inventory server is listening. Pass it the inventory base URL as its first program argument to override the local default. The *base URL* is the common address that the client combines with each request path.

```java
package com.example.inventory;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

public class CheckoutExample {

    public static void main(String[] args) {
        String baseUrl = args.length > 0 ? args[0] : "http://localhost:8080";

        try (HttpClient httpClient = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(2))
                .build()) {
            JdkClientHttpRequestFactory requestFactory =
                    new JdkClientHttpRequestFactory(httpClient);
            requestFactory.setReadTimeout(Duration.ofSeconds(3));

            RestClient restClient = RestClient.builder()
                    .baseUrl(baseUrl)
                    .requestFactory(requestFactory)
                    .build();

            CheckoutStockLookup lookup = new CheckoutStockLookup(new StockClient(restClient));
            lookup.findKnownStock("BK-42").ifPresentOrElse(
                    stock -> System.out.printf("%s: %d available%n", stock.sku(), stock.available()),
                    () -> System.out.println("Unknown SKU")
            );
        }
    }
}
```

The two- and three-second values are example settings, not recommendations for every service. The JDK connection timeout applies when establishing a new connection, not when reusing one. `JdkClientHttpRequestFactory` uses a Spring-managed timer. When it expires, Spring attempts to cancel the pending response future or, if the response is already available, closes its body stream. Do not read those settings as a hard cutoff for the entire `fetch` method, including reading and converting the body. In a long-running checkout application, build the client once and reuse it across calls. The `try` block here owns the client only because this program makes one call and exits.

```mermaid
flowchart TD
    A["Start inventory"] --> B["Run CheckoutExample"]
    B --> C{"Did the lookup return a stock record?"}
    C -->|"Yes"| D["Show the count"]
    C -->|"No, empty result after 404"| E["Show unknown SKU"]
    C -->|"No, exception"| F["Keep the failure visible"]
```
1. **Start inventory** runs `InventoryApplication`, builds the controller and its route, and opens the listening port.
2. **Run CheckoutExample** sends `GET /api/stock/BK-42` to inventory. Use the local base URL for two processes on one machine. From another machine, `localhost` refers to that other machine, not to inventory.
3. **Did the lookup return a stock record?** distinguishes a decoded record from an empty result or a thrown exception. Default status handling rejects `4xx` and `5xx` responses, but the sample does not require `2xx` explicitly or validate the decoded stock fields.
4. If yes, **Show the count** prints the inventory answer. With the sample records, that is `BK-42: 7 available`.
5. For the agreed `404`, **Show unknown SKU** prints the message for an absent record. Change the lookup to `BK-99` to take this branch.
6. For a failed call, **Keep the failure visible** lets the exception surface in this command-line example. A checkout application should report that stock could not be verified rather than display a made-up count.

Try three changes independently: look up `BK-43`, look up `BK-99`, and then stop inventory and run the original `BK-42` lookup again. The first gives a count you can trust as the answer to that lookup. The second tells you the record is absent under the API contract. The third tells you nothing about stock. That is the distinction to keep when you replace this in-memory catalog with a real service.

**Key points**
- Follow the call in order: address, connection, HTTP request, handler, response, and decoded result.
- Configure the destination from the caller’s point of view and set limits on waiting.
- Preserve the difference between an answer of zero and no usable answer.
