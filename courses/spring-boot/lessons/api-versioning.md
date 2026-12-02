# API Versioning

The checkout team reads `GET /products/SKU-42` to display a price. The response contains `priceCents: 1299`, and checkout formats it as `$12.99`. That field name, its numeric type, and its meaning are part of the **API contract**: the promises a server makes to the programs that call it.

Now a new storefront needs the currency in the response. You could replace `priceCents` with a `price` object containing an amount and a currency. The new storefront would work. The existing checkout would still look for `priceCents`, and a successful HTTP response would no longer be enough for it to display a price.

Instead, keep the old response available and offer the new response alongside it. Checkout asks for `1.0` and still gets `priceCents`. The storefront asks for `2.0` and gets `price.amountMinor` and `price.currency`. Both call the same URL and read the same product.

The work is not just naming the two versions. You have to make the choice predictable at the server, preserve it through any cache, and prove that a change for one client has not broken the other.

**API versioning lets clients select among documented versions of an HTTP contract so they can adopt breaking changes on their own schedule.**

## Decide When to Version

Start with the client that cannot upgrade this week. If that client can still send the same request, read the same fields, and act on the result the same way, you probably do not need a new version. Fixing an internal lookup or adding an optional response field may fit that rule. Removing a field, changing its type, or changing what its value means does not.

An additive change is one that leaves existing promises intact and adds something new. Adding `"currency": "USD"` beside `priceCents` can be additive if clients ignore unfamiliar fields and the price still means US cents. If that solves the problem, prefer it to carrying two contracts. Some clients instead validate the entire response against a closed list of fields, so check that assumption against real consumers.

For this lesson, the storefront contract deliberately replaces the old field. Its amount is expressed in **minor units**, the smallest units used for the currency: for USD, `1299` means 1,299 cents. Even though the number is unchanged, the client must read it at a different location and use the currency supplied with it. That is a breaking change.

```mermaid
flowchart TD
    Change["Proposed response change"] --> Check{"Can existing clients use it unchanged?"}
    Check -->|Yes| Keep["Keep the existing version"]
    Check -->|No| Split["Keep 1.0 and offer 2.0"]
    Split --> Migrate["Move clients on their own schedule"]
```
1. **Proposed response change** starts with an example payload and a statement of what its fields mean. That gives you something concrete to compare.
2. **Can existing clients use it unchanged?** asks about both reading the response and acting on it. A client that can parse a price but interprets it in the wrong currency is still broken.
3. On **Yes**, **Keep the existing version** avoids a second contract to document, test, and eventually retire.
4. On **No**, **Keep 1.0 and offer 2.0** gives new callers the changed contract without taking the old one away.
5. **Move clients on their own schedule** turns the server release and each client upgrade into separate events. You can verify a migration before relying on it.

Next choose where callers put the version. A path such as `/v1/products/SKU-42` makes the version visible in links and gives the versions different request URLs. A dedicated request header such as `API-Version: 1.0` keeps the URL unchanged, but any intermediary that routes or caches the request must account for the header. A query parameter such as `?api-version=1.0` is visible in the URL too; if you choose it, check that intermediaries preserve it rather than dropping or ignoring it.

This lesson uses the dedicated header so you can see the distinction between the product being requested and the contract used to describe it. Choose one documented selector for an endpoint. Accepting versions from several places introduces a question you then have to answer on every request: which value wins when they disagree?

**Key points**
- Version a change because it breaks a client contract, not because it changes server code.
- Keep additive changes in the current version when existing clients can accept them.
- Choose one version selector clients and intermediaries can reliably preserve.

## Build Two Versioned Handlers

A **handler** is the controller method Spring MVC selects to serve a request. Give each contract its own handler and response type. A response type used to carry data across the HTTP boundary is called a **data transfer object**, or DTO. Two DTOs make it possible to edit the new wire format without accidentally editing the old one.

Create a Maven project with this `pom.xml`. The Web MVC starter supplies the servlet application and JSON support. The test starter is for the contract checks at the end of the lesson.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>versioned-catalog</artifactId>
    <version>0.0.1-SNAPSHOT</version>

    <properties>
        <java.version>25</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

In `src/main/resources/application.yml`, tell Spring MVC where to read a version. With this resolver configured, requests to the versioned endpoint require a version by default. The sample declares its supported versions on the handlers, so there is no second list of version numbers to maintain.

```yaml
spring:
  mvc:
    apiversion:
      use:
        header: API-Version # Read the requested version from this header.
```

Put the Java source files in `src/main/java/com/example/catalog`. The application starts Spring Boot, and the catalog holds one immutable product. The catalog has no HTTP version logic; both handlers use the same lookup.

```java
package com.example.catalog;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CatalogApplication {

    public static void main(String[] args) {
        SpringApplication.run(CatalogApplication.class, args);
    }
}
```

```java
package com.example.catalog;

import java.util.Map;
import java.util.Optional;

import org.springframework.stereotype.Service;

@Service
public class ProductCatalog {

    private final Map<String, Product> products = Map.of(
            "SKU-42", new Product("SKU-42", 1299, "USD"));

    public Optional<Product> find(String sku) {
        return Optional.ofNullable(products.get(sku));
    }

    public record Product(String sku, long amountMinor, String currency) {
    }
}
```

The wrong change is to leave the old request contract in place but return the new DTO from it. For example, returning this body to a request with `API-Version: 1.0` breaks checkout even if the status is `200 OK`:

```json
{"sku":"SKU-42","price":{"amountMinor":1299,"currency":"USD"}}
```

The right change is to keep `getV1` returning `ProductV1` and register `getV2` separately. Both annotations specify fixed versions: `version = "1.0"` declares the `1.0` handler, not a fallback for every newer caller. Both responses also carry `Vary: API-Version`, an HTTP response header that tells caches that the request header influenced the response they received.

```java
package com.example.catalog;

import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping(path = "/products", produces = MediaType.APPLICATION_JSON_VALUE)
public class ProductController {

    private static final String VERSION_HEADER = "API-Version";

    private final ProductCatalog catalog;

    public ProductController(ProductCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping(path = "/{sku}", version = "1.0")
    public ResponseEntity<ProductV1> getV1(@PathVariable("sku") String sku) {
        ProductCatalog.Product product = findProduct(sku);
        return ResponseEntity.ok()
                .varyBy(VERSION_HEADER)
                .body(new ProductV1(product.sku(), product.amountMinor())); // Keep priceCents.
    }

    @GetMapping(path = "/{sku}", version = "2.0")
    public ResponseEntity<ProductV2> getV2(@PathVariable("sku") String sku) {
        ProductCatalog.Product product = findProduct(sku);
        Price price = new Price(product.amountMinor(), product.currency());
        return ResponseEntity.ok()
                .varyBy(VERSION_HEADER)
                .body(new ProductV2(product.sku(), price)); // Only 2.0 gets this shape.
    }

    private ProductCatalog.Product findProduct(String sku) {
        return catalog.find(sku)
                .orElseThrow(() -> new ResponseStatusException(
                        HttpStatus.NOT_FOUND, "Product not found"));
    }

    public record ProductV1(String sku, long priceCents) {
    }

    public record ProductV2(String sku, Price price) {
    }

    public record Price(long amountMinor, String currency) {
    }
}
```

```mermaid
flowchart TD
    Request["GET /products/SKU-42"] --> Header{"API-Version header"}
    Header -->|1.0| Old["getV1"]
    Header -->|2.0| New["getV2"]
    Old --> Catalog["ProductCatalog"]
    New --> Catalog
    Old --> Cents["JSON with priceCents"]
    New --> Money["JSON with price object"]
```
1. **GET /products/SKU-42** identifies the product. The URL does not identify the response contract.
2. **API-Version header** supplies the missing choice. `1.0` selects **getV1**, while `2.0` selects **getV2**. The diagram shows the two supported values.
3. **getV1** and **getV2** each call **ProductCatalog** for `SKU-42`. Exactly one handler runs for a request.
4. After that lookup, **getV1** returns **JSON with priceCents**. The old client does not need to know about the new shape.
5. After the same lookup, **getV2** returns **JSON with price object**. The new client can use the currency and amount together.

Start the app with `mvn spring-boot:run`. From another terminal, change only the version header:

```bash
curl -sS -i -H 'API-Version: 1.0' http://localhost:8080/products/SKU-42
curl -sS -i -H 'API-Version: 2.0' http://localhost:8080/products/SKU-42
```

The first response body is:

```json
{"sku":"SKU-42","priceCents":1299}
```

The second response body is:

```json
{"sku":"SKU-42","price":{"amountMinor":1299,"currency":"USD"}}
```

The conversion in `getV1` is valid because the sample catalog only sells in USD. If you later add a non-USD price, you cannot put its minor-unit amount in `priceCents`, even if that currency also uses cents. Decide what `1.0` will offer before adding those products; the field promises US cents.

**Key points**
- `application.yml` tells MVC where to find the request version.
- Each fixed version has its own handler and response DTO.
- Share product lookup code, but keep each version's HTTP promises explicit.

## Under the Hood

### At Startup: Build the Routing Metadata

Spring Boot reads `spring.mvc.apiversion.use.header` and configures Spring MVC to resolve versions from `API-Version`. A **version resolver** extracts the requested value. The **version strategy** governs how MVC parses and validates that value. With the default semantic parser, version components are compared as numbers: `1.10` is later than `1.2`, not a smaller decimal fraction.

During initialization, `RequestMappingHandlerMapping` inspects controller methods for mapping annotations. It combines `@RequestMapping` on `ProductController` with `@GetMapping` on each method. The result is a `RequestMappingInfo` for each handler. That metadata includes conditions for the path, HTTP method, supported response media type, and version. A **media type**, such as `application/json`, describes the format of an HTTP body.

The version part of the metadata is a `VersionRequestCondition`. Both entries have the path pattern `/products/{sku}`, the method `GET`, and the response format `application/json`. Their version conditions differ. That difference is what lets both mappings be registered; Java method names and return types do not distinguish HTTP routes.

The mapping registry associates each `RequestMappingInfo` with a `HandlerMethod`, which identifies the controller bean and the Java method to invoke. MVC also detects the supported versions from the declared mappings in this example. The registry and version configuration are shared across requests. Spring does not scan the controller's annotations again for each product read.

### At Request Time: Select First, Then Invoke

The servlet container receives the HTTP request and presents it to Spring MVC's `DispatcherServlet`. A **servlet** is a Java component the container calls to handle requests. `DispatcherServlet` coordinates the work: it asks for a handler first, then gives the selected handler to an adapter that knows how to invoke it.

```mermaid
sequenceDiagram
    participant Client
    participant Container as Servlet container
    participant MVC as Dispatcher
    participant Mapping as Mapping
    participant Adapter as Adapter
    participant Product as Controller
    Client->>Container: GET /products/SKU-42 with API-Version 2.0
    Container->>MVC: Dispatch servlet request
    MVC->>Mapping: Find a handler
    Mapping->>Mapping: Match path, method, media type, and version
    Mapping-->>MVC: Return selected handler
    MVC->>Adapter: Invoke selected handler
    Adapter->>Product: Call getV2 with SKU-42
    Product-->>Adapter: Return status, headers, and DTO
    Adapter->>Adapter: Apply status and headers, write JSON
    Adapter-->>MVC: Finish handler invocation
    MVC-->>Container: Return from servlet dispatch
    Container-->>Client: Complete HTTP response
```
1. **Client** sends `GET /products/SKU-42` with `API-Version: 2.0` to the **Servlet container**, which dispatches it to **Dispatcher**, the `DispatcherServlet`. The version is request data, not part of the product path.
2. **Dispatcher** asks **Mapping**, the `RequestMappingHandlerMapping`, to find the handler for this request. No catalog lookup has happened yet.
3. **Mapping** evaluates the stored conditions against the request. The strategy reads and parses `2.0` and checks that it is supported. The path and method identify the product endpoint; the version distinguishes `getV2` from `getV1`.
4. **Mapping** returns the selected handler to **Dispatcher**. It also makes the extracted path variable available for the invocation that follows.
5. **Dispatcher** delegates to **Adapter**, the `RequestMappingHandlerAdapter`. The mapping chooses the method; the adapter prepares and invokes it.
6. **Adapter** uses `ServletInvocableHandlerMethod` to invoke **Controller**. `PathVariableMethodArgumentResolver` supplies `SKU-42` as the `sku` argument to `getV2`.
7. **Controller** reads the product and returns a `ResponseEntity<ProductV2>` to **Adapter**. The response entity carries the status, `Vary` header, and body object.
8. **Adapter** handles that return value through `HttpEntityMethodProcessor`. It applies the status and headers and uses an HTTP message converter to write the body. For this JSON response, `JacksonJsonHttpMessageConverter` serializes the record into JSON. Jackson does not choose the version; it writes the object the selected handler returned.
9. **Adapter** finishes the handler invocation and returns control to **Dispatcher**. There is no page template to render because the response body has been written.
10. **Dispatcher** finishes processing and the servlet container completes the HTTP response to **Client**.

This example runs synchronously: the request thread does the routing, product lookup, and response writing. There is no thread per version. Each request has its own header, path variables, and response object, while the controller and its immutable catalog data are shared. Putting the requested version in a mutable controller field would let concurrent requests overwrite one another. The sample has no reason to store it there.

The rejection path branches before handler invocation. For this endpoint, a missing required version or a well-formed but unsupported value such as `3.0` produces `400 Bad Request` under this configuration. A supported version with a missing product is different: the handler runs, the lookup finds nothing, and the controller reports `404 Not Found`. That distinction tells callers whether to fix the version or check the SKU.

### See It Yourself

Merge this logging setting into `application.yml` and restart the app. Send the two successful requests again and look for the mapping selected for each one.

```yaml
logging:
  level:
    org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping: TRACE
```

For a debugger walkthrough, set a breakpoint in `AbstractHandlerMethodMapping.lookupHandlerMethod` and another in `ProductController.getV2`. On a `2.0` request, inspect the header at the first breakpoint and `sku` at the second. Repeat with `3.0`: the lookup runs, but `getV2` does not. Remove the trace setting after the exercise so normal traffic does not generate routing detail on every request.

**Key points**
- Startup builds and registers mapping metadata; requests evaluate that metadata.
- Version selection happens before the controller runs and before Jackson writes JSON.
- A rejected version never reaches the product lookup in this endpoint.

## Keep Both Versions Safe in Production

A **shared cache** stores a response so that it can serve later requests without calling your application, also called the origin. Its **cache key** is the set of request values it uses to decide whether a stored response applies. If a cache uses only the URL for this endpoint, both contracts can end up sharing one entry.

Suppose a `2.0` request reaches the origin first and the cache stores the nested `price` response. Checkout arrives a moment later with `API-Version: 1.0`. If the cache sees only `/products/SKU-42`, it can reply with the `2.0` body. Your application logs will not show `getV2` serving that checkout request because the request never reached Spring.

```mermaid
flowchart TD
    Request["Same URL with two API-Version values"] --> Key{"Does the cache distinguish the versions?"}
    Key -->|No| Mixed["One entry can serve both callers"]
    Key -->|Yes| Separate["Separate entries for 1.0 and 2.0"]
    Separate --> Load["More entries and possible origin misses"]
```
1. **Same URL with two API-Version values** is valid at the origin because the server can select either handler.
2. **Does the cache distinguish the versions?** asks whether the cache can tell that a stored response for one header value is not valid for the other.
3. On **No**, **One entry can serve both callers** means a caller may see the wrong JSON even though both handlers work correctly when called directly.
4. On **Yes**, **Separate entries for 1.0 and 2.0** means a stored response applies only to requests for its version.
5. **More entries and possible origin misses** is the cost of that separation. A request for a newly launched version cannot use an already warm entry for the old one, so the origin handles the first reads for the new version.

For a public response that you have deliberately chosen to cache for 30 seconds, these headers are wrong when a cache uses only the URL:

```http
HTTP/1.1 200 OK
Content-Type: application/json
Cache-Control: public, max-age=30
```

The corresponding response tells a cache that honors `Vary` to take the version header into account:

```http
HTTP/1.1 200 OK
Content-Type: application/json
Cache-Control: public, max-age=30
Vary: API-Version
```

The example controller sets `Vary` on its successful responses; it does not set the public cache policy shown here. In a deployment, verify that the gateway forwards `API-Version` and that the shared cache honors `Vary` or includes the version header in its cache key. If it cannot distinguish the contracts, bypass shared caching for this route. Apply a deliberate policy to errors too: if a version-dependent error can be stored, it needs the same version separation or a policy that prevents storage.

Test through the public entry point, not just against the application port. Start with an uncached product URL and request `1.0`, then `2.0`, then `1.0` again. Check all three bodies. Start from an empty entry again and reverse the order. Testing only one order can miss a configuration that happens to return the right shape for the first caller.

Track request counts, errors, and response times for each supported version. Use a bounded set of labels, such as `1.0`, `2.0`, and `rejected`, rather than creating a distinct metric for each raw header value that a caller sends. Compare those signals with cache misses and origin traffic during the rollout. A hot catalog can see more origin work when the new contract launches, even if each request does exactly the same amount of Java work.

**Key points**
- A cache that ignores the version can break clients without sending a request to Spring.
- Test header forwarding and cache separation through the same entry point clients use.
- Track supported versions separately and keep arbitrary request values out of metric labels.

## What API Versioning Is NOT

### Not an Application Release Number

The application release identifies the code you deploy. The API version identifies a contract you expose. One deployment of the catalog can serve both `1.0` and `2.0`. The next deployment can improve the product lookup without changing either version. If callers must update their version header after every release, you have coupled their deployments to yours without giving them a useful compatibility guarantee.

```mermaid
flowchart LR
    Release["One catalog deployment"] --> Old["Contract 1.0"]
    Release --> New["Contract 2.0"]
    Old --> Checkout["Checkout"]
    New --> Storefront["Storefront"]
```
1. **One catalog deployment** runs the application with both handler methods registered.
2. Its arrow to **Contract 1.0** shows that the deployment preserves the original response shape.
3. Its arrow to **Contract 2.0** shows that the same deployment offers a second response shape.
4. **Contract 1.0** serves **Checkout**, which reads `priceCents` and can defer its upgrade.
5. **Contract 2.0** serves **Storefront**, which reads the amount and currency together without requiring a second application deployment.

### Not the Same as Choosing JSON

**Content negotiation** is how a client and server agree on a response format. A client can send `Accept: application/json` to say that it accepts JSON. That does not tell this catalog which JSON fields it expects. Both versions produce `application/json`, and both can satisfy the same `Accept` header.

```bash
curl -sS -i \
  -H 'Accept: application/json' \
  -H 'API-Version: 2.0' \
  http://localhost:8080/products/SKU-42
```

Here `Accept` asks for a format the controller offers, while `API-Version` asks for the `2.0` contract. Some APIs deliberately carry a version in a media-type parameter instead. Plain `application/json` still does not identify a version unless the API has defined a separate rule for doing so.

### Not Permission to Guess What the Client Wants

Without a version, the server does not know whether the caller expects `priceCents` or `price`. Treating an omitted header as “give me the newest one” seems convenient until a server deploy changes the meaning of a request the caller has sent for months. Treating `3.0` as `2.0` has the same problem: a successful status would hide the fact that the requested contract was not honored.

```bash
# Wrong for this endpoint: no version or an unsupported version.
curl -sS -i http://localhost:8080/products/SKU-42
curl -sS -i -H 'API-Version: 3.0' http://localhost:8080/products/SKU-42

# Right: checkout explicitly asks for the shape it can read.
curl -sS -i -H 'API-Version: 1.0' http://localhost:8080/products/SKU-42
```

The first two requests receive `400 Bad Request`; the third receives `200 OK`. This sample assumes checkout already sends a header. If an existing public endpoint accepts headerless requests, making the header mandatory is itself a breaking change. Preserve the old behavior for those requests during migration, or leave the old entry point available and introduce a versioned one separately.

**Key points**
- One application release can expose several versions of an API contract.
- JSON is a format; `1.0` and `2.0` describe different promises about that format.
- Keep any legacy default pinned to a documented contract, not the newest deployment.

## Putting It All Together

The useful regression test sends the same request to the same URL twice and changes only the version. Calling `getV1` and `getV2` directly would test the projections, but it would not catch a wrong header name, missing mapping, or serialization change. `MockMvcTester` exercises the MVC request pipeline without opening a network port.

Put this test in `src/test/java/com/example/catalog/ProductVersionTest.java`. The exact body checks are appropriate for these tiny example payloads: they catch replacing `priceCents` with `price` even when the response still has status `200`. For a real contract that explicitly allows added fields, assert the promises you intend to keep rather than freezing every field forever.

```java
package com.example.catalog;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.HttpStatus;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

@SpringBootTest
@AutoConfigureMockMvc
class ProductVersionTest {

    private static final String PRODUCT_PATH = "/products/SKU-42";
    private static final String VERSION_HEADER = "API-Version";

    private final MockMvcTester mvc;

    @Autowired
    ProductVersionTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void versionOneKeepsPriceInCents() {
        assertThat(mvc.get().uri(PRODUCT_PATH).header(VERSION_HEADER, "1.0"))
                .hasStatusOk()
                .bodyJson()
                .isStrictlyEqualTo("""
                        {"sku":"SKU-42","priceCents":1299}
                        """);
    }

    @Test
    void versionTwoIncludesCurrency() {
        assertThat(mvc.get().uri(PRODUCT_PATH).header(VERSION_HEADER, "2.0"))
                .hasStatusOk()
                .bodyJson()
                .isStrictlyEqualTo("""
                        {"sku":"SKU-42","price":{"amountMinor":1299,"currency":"USD"}}
                        """);
    }

    @Test
    void missingVersionIsRejected() {
        assertThat(mvc.get().uri(PRODUCT_PATH))
                .hasStatus(HttpStatus.BAD_REQUEST);
    }

    @Test
    void unsupportedVersionDoesNotFallBack() {
        assertThat(mvc.get().uri(PRODUCT_PATH).header(VERSION_HEADER, "3.0"))
                .hasStatus(HttpStatus.BAD_REQUEST);
    }
}
```

Run `mvn test`. These tests verify routing, the strict version requirement, and the JSON written by the app. They do not prove that a gateway preserves the header or that a cache separates versions. Those are checks for a running deployment.

```mermaid
flowchart TD
    Verify["Verify both contracts in tests"] --> Deploy["Deploy both handlers"]
    Deploy --> Edge["Check gateway and cache behavior"]
    Edge --> Move["Move clients to 2.0"]
    Move --> Decide{"Can 1.0 be retired?"}
    Decide -->|No| Move
    Decide -->|Yes| Retire["Remove 1.0 after the support window"]
```
1. **Verify both contracts in tests** makes the old checkout response a condition of shipping the new storefront response.
2. **Deploy both handlers** makes `2.0` available without taking `1.0` away. Deploy it to every instance serving the endpoint before directing new callers to it.
3. **Check gateway and cache behavior** verifies that the application-level distinction survives the public route. Test both versions after a cache entry has been populated.
4. **Move clients to 2.0** lets each consumer upgrade when ready. Watch the error rate and help clients confirm they are sending the intended header.
5. **Can 1.0 be retired?** combines traffic evidence with your support commitment. On **No**, return to **Move clients to 2.0** and keep the old contract working.
6. On **Yes**, **Remove 1.0 after the support window** ends the cost of serving and testing it. Remove or expire stored `1.0` responses too, so a cache does not continue serving a contract the origin has retired.

The point of the two handlers is not to keep both forever. It is to make the breaking change without forcing a coordinated deployment. You can release the new contract, observe clients adopt it, and remove the old one when doing so is an explicit decision rather than an accident.

**Key points**
- Test old and new response bodies through MVC, not only by invoking controller methods.
- Deploy support for the new version before switching clients to it.
- Retire a contract based on consumer evidence and the support window, not just the age of its code.
