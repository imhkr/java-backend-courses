# Your First REST Controller

A library kiosk knows a book’s catalog number, `42`, but needs its title. Your Java application can look up the book. The kiosk runs in a different process, so it can’t call that Java method directly. It can send an HTTP request instead.

The kiosk sends `GET /api/books/42`. `GET` asks to read something, and `/api/books/42` identifies which book to read. Before you connect that request to the catalog, the kiosk has no way to get the title.

Once you connect it, the kiosk gets status `200`, meaning the read succeeded. The response body carries the book’s ID and title as JSON, a text format the kiosk can parse. The kiosk displays the title without knowing where your application stores it.

When the kiosk asks for book `99`, the catalog finds nothing. The server returns `404` rather than `200` with an empty body. The kiosk can now distinguish “display this title” from “show Book not found.”

**A REST controller is a Spring-managed object that maps HTTP requests to Java methods and turns their results into HTTP responses for the resources clients address.**

## Start With the HTTP Contract

An **HTTP contract** is what a client can count on when it sends a request. Start with one operation: `GET /api/books/{id}`. The braces declare a **path variable**, a named part of the path that changes between requests. The kiosk sends `42`, not `{id}`. The book is the **resource**, the thing the client addresses; the JSON is its **representation**, the data you send about it.

A **header** is a named piece of HTTP metadata. The kiosk sends `Accept: application/json` to say it can read JSON. On success, the server sends `Content-Type: application/json` to say what it actually wrote. These headers describe different sides of the exchange. The successful body looks like this:

```json
{
  "id": 42,
  "title": "The Java Workshop"
}
```

Choose fields for the kiosk, not because they happen to be in storage. If the catalog starts recording supplier costs, the kiosk shouldn’t receive them automatically. Changing `id` from a number to a string can also break a client even if the title still displays correctly.

```mermaid
flowchart TD
    P["Matching book path: GET or a rejected method such as POST"] --> M["HTTP method supported"]
    M -->|"no"| W["405 with Allow"]
    M -->|"GET"| A["JSON acceptable"]
    A -->|"no"| N["406 Not Acceptable"]
    A -->|"yes"| I["ID converts to long"]
    I -->|"no"| B["400 Bad Request"]
    I -->|"yes"| L["Catalog lookup"]
    L -->|"found"| S["200 with book JSON"]
    L -->|"absent"| F["404 with no body"]
    L -->|"throws an unexpected exception MVC does not resolve"| E["500 Internal Server Error"]
```
1. The chart assumes the path has the shape `/api/books/{id}` and covers `GET` and rejected methods such as `POST`. It shows which outcome Spring MVC reports, not the internal order in which MVC evaluates mapping conditions.
2. An unsupported method, such as `POST`, gets **405 with Allow**. The `Allow` response header lists methods supported for that target. It tells the kiosk which operations are available, not whether book `42` exists. MVC also supports `HEAD` for a `GET` mapping and can handle `OPTIONS` automatically.
3. For `GET`, MVC checks **JSON acceptable**. If the client accepts only `text/plain`, it gets **406 Not Acceptable** before the catalog is called.
4. If JSON is acceptable, MVC checks **ID converts to long**. A segment such as `not-a-number` gets **400 Bad Request** before the controller runs.
5. When conversion succeeds, the controller calls **Catalog lookup**. A found book yields **200 with book JSON**; an absent book yields **404 with no body**.
6. If **Catalog lookup** throws an unexpected exception that no MVC exception resolver handles, the request ends in **500 Internal Server Error**, not `404`. Failure to read the catalog is not evidence that the book is absent.

A completely unmatched path, such as `/api/book/42`, can also get `404`. That request never reaches the book controller. The `404` for `/api/books/99` comes from a lookup that ran and returned no book. The status alone doesn’t distinguish the two.

Keep `GET` a read: it shouldn’t reserve a book or change its availability. If the kiosk loses the response and sends the same read again, the book’s availability may have changed in the meantime, but the retry itself shouldn’t change it.

**Key points**
- A matching path with an unsupported method produces `405`; `Allow` tells the client which methods are supported.
- Method and format matching happen before ID conversion and lookup.
- A catalog miss and a catalog failure are different outcomes: `404` versus an unhandled `500`.

## Build the Controller

Use Java 25 and Maven 3.9 or later. The `pom.xml` below targets the course stack, Spring Boot `4.2.0`. If Maven reports that it cannot resolve that parent, check the coordinates and whether your Maven repository or mirror carries the release. If it doesn’t, use a released Boot `4.x` version available to you that supports Java 25; `4.0.0` is a published baseline. Change the parent version rather than mixing individual Spring versions. On a Boot `3.x` project, the equivalent application starter is `spring-boot-starter-web`; the test dependencies and imports below target Boot `4.x`, so switching to `3.x` is not just a parent-version change.

The Web MVC starter brings in MVC, JSON support, and embedded Tomcat. **Embedded** means Tomcat listens for HTTP connections inside your application process. The MVC test starter supplies the tools used in the final section.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>catalog</artifactId>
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

Put these five types in `src/main/java/com/example/catalog/`, each in a file named after its public type. `@SpringBootApplication` starts configuration and enables **component scanning**: Spring looks for annotated classes in this package and its subpackages. A **bean** is an object managed by Spring’s application context, which creates and connects those objects.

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

`Book` is the catalog’s internal model. `BookResponse` is the data transfer object, or **DTO**: the type that describes what goes to the kiosk. Both are records, which declare their data in the type header. The two happen to have the same fields now, but adding an internal field to `Book` won’t add it to the JSON.

```java
package com.example.catalog;

public record Book(long id, String title) {
}
```

```java
package com.example.catalog;

public record BookResponse(long id, String title) {
}
```

`@Service` makes `BookCatalog` discoverable by component scanning. The catalog holds an unmodifiable map so the sample needs no database. `Optional` represents either a found book or no book; an unexpected failure is not an empty result.

```java
package com.example.catalog;

import java.util.Map;
import java.util.Optional;

import org.springframework.stereotype.Service;

@Service
public class BookCatalog {

    private final Map<Long, Book> books = Map.of(
            42L, new Book(42L, "The Java Workshop"),
            7L, new Book(7L, "HTTP by Example")
    );

    public Optional<Book> findById(long id) {
        return Optional.ofNullable(books.get(id));
    }
}
```

`@RestController` combines `@Controller` and `@ResponseBody`, so ordinary return values are written to the HTTP response body by default. Explicit return types such as `ModelAndView` still use their own MVC return-value handlers. A **handler** is the Java method that processes a matched request. `ResponseEntity` describes the response status, headers, and body. Its `of` method returns `200` with the value from a present `Optional`, or `404` with no body for an empty one.

```java
package com.example.catalog;

import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/books")
public class BookController {

    private final BookCatalog catalog;

    public BookController(BookCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping(path = "/{id}", produces = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<BookResponse> getBook(@PathVariable("id") long id) {
        return ResponseEntity.of(catalog.findById(id)
                .map(book -> new BookResponse(book.id(), book.title()))); // Map only the public fields.
    }
}
```

The class-level `@RequestMapping` supplies the path prefix. `@GetMapping` adds the method, remaining path, and response **media type**, the name for the body’s format. `@PathVariable("id")` binds the segment named `id` to the Java argument. Spring converts the text to a `long` before calling the method.

```mermaid
flowchart TD
    S["Spring context"] -->|"creates"| C["BookCatalog"]
    S -->|"injects catalog into"| R["BookController"]
    R -->|"looks up request ID"| C
    C -->|"returns inside an Optional on a hit"| B["Book"]
    B -->|"controller reads id() and title()"| D["BookResponse"]
```
1. The **Spring context** creates **BookCatalog** from its scanned `@Service` declaration.
2. The **Spring context** supplies **BookCatalog** to **BookController** through its constructor. This is **constructor injection**: the controller receives its dependency instead of constructing it for each request.
3. When MVC invokes **BookController**, it passes the current request’s ID. **BookController** uses that ID to look up the resource in **BookCatalog**.
4. On a hit, **BookCatalog** returns a **Book** wrapped in an `Optional`. On a miss, it returns an empty `Optional`, so there is no book to map.
5. **BookController** reads `id()` and `title()` from **Book** and passes those values to **BookResponse**. It doesn’t expose the catalog’s object as the HTTP body.

Set the port in `src/main/resources/application.yml`:

```yaml
server:
  port: 8080
```

Run `mvn -version` to confirm Maven uses Java 25, then run `mvn spring-boot:run` from the directory containing `pom.xml`. Leave that process running for the manual checks at the end.

**Key points**
- The path prefix and method mapping combine into one endpoint.
- Constructor injection gives the controller its dependency before it handles requests.
- The catalog returns an `Optional<Book>`; on a hit, the controller decides which values go into `BookResponse`.

## Under the Hood

### Startup: register the mapping

Spring does not rescan annotations for every request. As the application context starts, `RequestMappingHandlerMapping` inspects controller types. It registers a `RequestMappingInfo` containing the path pattern, HTTP method, and response format, paired with a `HandlerMethod` that identifies the controller bean and Java method. There is one registration for `/api/books/{id}`, not one per book. Boot opens the embedded Tomcat listening port after it initializes the application’s non-lazy singleton beans. A **singleton** here is a bean instance shared within the application context.

If a second method declares the same mapping conditions, there is no tie to break at request time. Registration fails with an `Ambiguous mapping` error and the application doesn’t start. To see it, temporarily add this type alongside the working controller, then remove it before proceeding:

```java
package com.example.catalog;

import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ConflictingBookController {

    @GetMapping(path = "/api/books/{id}", produces = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<BookResponse> duplicate(@PathVariable("id") long id) {
        return ResponseEntity.notFound().build(); // Same mapping even though the method name differs.
    }
}
```

A **regular expression**, or regex, lets you restrict which segments match. If the contract says IDs contain only decimal digits, change the existing annotation to the following. This is a replacement, not a second handler:

```java
@GetMapping(path = "/{id:[0-9]+}", produces = MediaType.APPLICATION_JSON_VALUE)
```

That change alters the contract: `not-a-number` now fails path matching and gets `404` in this app. It no longer matches and then fails conversion with `400`. A digits-only value larger than a `long` can still match the regex and fail conversion. Keep the original mapping for the tests below.

### Request time: match, bind, invoke, write

A Tomcat worker handles this synchronous request and passes it to Spring MVC’s `DispatcherServlet`, the entry point that coordinates request processing. The mapping selects the method; the adapter is the object that prepares its arguments, calls it, and processes its return value.

```mermaid
sequenceDiagram
    participant T as Tomcat
    participant D as Dispatcher
    participant M as Mapping
    participant A as Adapter
    participant C as Controller
    T->>D: Dispatch GET /api/books/42
    D->>M: Match path, method, and format
    M-->>D: Return handler chain
    D->>A: Invoke the handler
    A->>C: Call getBook with 42
    C-->>A: Return 200 and BookResponse
    A-->>D: Finish writing the response
    D-->>T: Finish servlet dispatch
```
1. **Tomcat** hands the request to **Dispatcher**, the `DispatcherServlet`, as Jakarta Servlet request and response objects. Your controller doesn’t read from the network socket.
2. **Dispatcher** calls **Mapping**, the `RequestMappingHandlerMapping`, to match the path, method, and format. Choosing a response format the client accepts is called **content negotiation**.
3. **Mapping** returns a `HandlerExecutionChain` containing the `HandlerMethod` and puts the matched path variables into request attributes. The extracted ID is still the string `"42"`.
4. **Dispatcher** delegates invocation to **Adapter**, the `RequestMappingHandlerAdapter`. The adapter prepares a `ServletInvocableHandlerMethod` to bind arguments and call the handler.
5. **Adapter** calls **Controller** with `42` as a `long`. First, `PathVariableMethodArgumentResolver` gets the string from the request attributes, and a `WebDataBinder` converts it. If conversion fails, the call to **Controller** never happens.
6. **Controller**, the `BookController`, looks up the book and returns a `ResponseEntity` containing status `200` and a `BookResponse`. No JSON has been written yet.
7. In **Adapter**, `HttpEntityMethodProcessor` applies the status and headers and uses a **message converter**, an object that writes a Java value in the HTTP format. In this setup, `JacksonJsonHttpMessageConverter` uses Jackson 3 to serialize the record to the response. For an empty `404` response, there is no book body to write.
8. **Dispatcher** returns control to **Tomcat**, which handles sending the response over the connection. MVC doesn’t look for a page to render.

If `findById` throws an unexpected exception, the controller never returns a `ResponseEntity`. If MVC doesn’t resolve the exception, it propagates to Tomcat. The container performs an error dispatch to Boot’s `/error` endpoint. With default settings and `Accept: application/json`, the kiosk gets `500` and Boot’s default JSON error body, not a `BookResponse`:

```json
{
  "timestamp": "2026-12-02T10:00:00.000+00:00",
  "status": 500,
  "error": "Internal Server Error",
  "path": "/api/books/42"
}
```

That timestamp is illustrative. The default body is not a custom error contract. If a future database cannot be reached, let the failure remain a failure unless you explicitly translate a known temporary outage, for example to `503 Service Unavailable`. Don’t catch a database exception and return `Optional.empty()`: that tells the kiosk the book doesn’t exist.

### See It Yourself

Add this top-level `logging` entry alongside `server` in `application.yml` for local debugging:

```yaml
logging:
  level:
    org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping: TRACE
    org.springframework.web.servlet.DispatcherServlet: DEBUG
```

Restart and look for the mapping at startup. Set breakpoints in `DispatcherServlet.doDispatch()` and `BookController.getBook()`. Send `/api/books/42`, then `/api/books/not-a-number`. Both reach the dispatcher; only the first reaches the controller. To watch the default `500` path locally, stop the app, temporarily replace the body of `findById` with `throw new IllegalStateException("Catalog unavailable");`, and restart it. Repeat `GET /api/books/42` with `Accept: application/json`. Then restore the lookup and restart the app again.

**Key points**
- An identical mapping fails at startup; a regex changes which requests match at all.
- Matching, converting an argument, and serializing a result are separate steps.
- An unhandled lookup failure reaches Boot’s error endpoint rather than returning a book or an empty `404`.

## Keep Requests Independent Under Load

Two Tomcat workers can call the same singleton controller at once. Each call has its own arguments and local variables, but both calls share the controller’s fields. Keep the catalog dependency in a field and the current request’s ID in an argument.

This counterexample compiles but is not part of the application. One request can overwrite the ID before another request uses it.

```java
package com.example.catalog;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class RacyBookController {

    private final BookCatalog catalog;
    private long requestedId;

    public RacyBookController(BookCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping("/examples/racy-books/{id}")
    public ResponseEntity<BookResponse> getBook(@PathVariable("id") long id) {
        requestedId = id; // Wrong: another request can overwrite this shared field.
        return ResponseEntity.of(catalog.findById(requestedId)
                .map(book -> new BookResponse(book.id(), book.title())));
    }
}
```

```mermaid
sequenceDiagram
    participant A as Request A
    participant B as Request B
    participant F as Shared field
    A->>F: Store 42
    B->>F: Store 7
    A->>F: Read lookup ID
    F-->>A: Return 7 in this execution
    A->>A: Look up book 7
```
1. **Request A** stores `42` in **Shared field** and pauses before reading it back.
2. **Request B** stores `7` in **Shared field** on the same controller.
3. **Request A** resumes and reads its lookup ID from **Shared field**, not from its method argument.
4. **Shared field** returns `7` in this possible execution. The diagram shows one value A can observe, not a guarantee about visibility between threads.
5. **Request A** looks up book `7` and can return valid JSON with status `200` for the wrong book.

The working controller passes `id` directly to `catalog.findById(id)`. Making `requestedId` `volatile` would improve visibility of writes, but it wouldn’t stop B from writing between A’s store and read. Locking the entire handler would make callers wait to protect a field you don’t need.

Keeping request state local doesn’t make a slow dependency faster. If a blocking database replaces the map and the application has 20 database connections, only 20 requests can hold a connection at once. During a burst of 80 reads, requests that can’t get a connection may wait or time out. More servlet workers don’t add database capacity.

### Retrying a reservation is a different problem

A reservation changes state. Suppose the kiosk sends `POST /api/books/42/reservations`, the server saves the reservation, and the response is lost. A retry handled by another worker or another application process must not create a second reservation. An **idempotency key** is a client-generated identifier reused for attempts at the same operation, not for separate reservations.

Scope the key to the authenticated caller and the reservation operation. In one database transaction, use a uniqueness constraint to claim the key, create the reservation, and save the reservation ID and response outcome. A transaction commits these changes together or rolls them back together. With a committed result for the same key and request, return that result, such as `201 Created` with the original `Location` header pointing to the reservation. Reject reuse of the key with different input, for example with `409 Conflict`.

The wrong design checks an in-memory set or queries for the key and then inserts without a uniqueness constraint. Two workers can both see no key and proceed. With a database-enforced claim, only the winner creates the reservation. A concurrent duplicate can wait for the winner’s transaction and then read the committed result; if the winner rolls back, a retry can claim the key. Retain results for at least the retry window you promise clients. After that window, you can’t promise that an old retry will be recognized.

**Key points**
- Store dependencies in fields and request-specific values in arguments or local variables.
- Adding servlet workers doesn’t remove waits on a saturated database connection pool.
- To prevent duplicate reservations, commit the uniqueness claim, reservation, and replayable outcome together.

## What a REST Controller Is NOT

### Not the HTTP server

Tomcat owns the listening port and accepts connections. The controller handles requests after MVC matches them. If the kiosk gets connection refused, check that the process started and is listening on the expected port. A breakpoint in `getBook` won’t help if no connection reached the server.

### Not a page renderer

A **view** renders a response, often by combining a template with data. In an ordinary `@Controller` method without a response-body annotation, the following `String` names a view rather than supplying a body:

```java
package com.example.catalog;

import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.GetMapping;

@Controller
public class BookPageController {

    @GetMapping("/examples/book-page")
    public String showBookPage() {
        return "book"; // Selects a view named book; does not write the string.
    }
}
```

This is a counterexample, not a page you can run with the sample. The project has no template engine or `book` view. Adding this controller as written won’t render a book page. The kiosk endpoint uses `ResponseEntity<BookResponse>` because it needs HTTP status and JSON, not a named view.

```mermaid
flowchart TD
    R["Handler result"] -->|"String from BookPageController"| V["View name"]
    V -->|"no book view supplied"| F["No rendered book page"]
    R -->|"ResponseEntity from BookController"| H["HTTP status and optional body"]
    H -->|"book present"| J["200 with JSON"]
    H -->|"book absent"| N["404 with no body"]
```
1. A **Handler result** of `"book"` from `BookPageController` becomes a **View name**. MVC tries to resolve it rather than writing the string to the body.
2. The sample supplies no matching view, so that path produces **No rendered book page**.
3. A **Handler result** of `ResponseEntity` from `BookController` supplies **HTTP status and optional body** directly.
4. When a book is present, **HTTP status and optional body** becomes **200 with JSON** through message conversion.
5. When the book is absent, **HTTP status and optional body** becomes **404 with no body**. Neither branch needs a view.

### Not a persistence layer

**Persistence** means retaining data beyond the life of an application process. The map is rebuilt when the app restarts. A real catalog can read from durable storage without changing the kiosk’s URL or response fields. Keep storage decisions in the catalog and HTTP decisions in the controller.

**Key points**
- The server accepts connections; the controller handles matched application requests.
- A view name selects something to render; a `ResponseEntity` describes the HTTP response.
- Clients shouldn’t need to know where the catalog stores its books.

## Putting It All Together

An **MVC slice test** loads the controller and MVC infrastructure without opening a network port or loading the real catalog. `MockMvcTester` drives that infrastructure using servlet test objects. `@MockitoBean` supplies a mock catalog whose answers the test controls. This tests the route, argument conversion, status, and JSON together. Calling `getBook(42)` directly can’t test those framework decisions.

Put this test in `src/test/java/com/example/catalog/BookControllerTest.java`. Run it with `mvn test`.

```java
package com.example.catalog;

import java.util.Optional;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

@WebMvcTest(BookController.class)
class BookControllerTest {

    private final MockMvcTester mvc;

    @MockitoBean
    private BookCatalog catalog;

    @Autowired
    BookControllerTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void returnsBookAsJson() {
        when(catalog.findById(42L))
                .thenReturn(Optional.of(new Book(42L, "The Java Workshop")));

        assertThat(mvc.get().uri("/api/books/42").accept(MediaType.APPLICATION_JSON))
                .hasStatusOk()
                .hasContentTypeCompatibleWith(MediaType.APPLICATION_JSON)
                .bodyJson().isStrictlyEqualTo("""
                        {"id":42,"title":"The Java Workshop"}
                        """);
    }

    @Test
    void returnsEmptyNotFoundForMissingBook() {
        when(catalog.findById(99L)).thenReturn(Optional.empty());

        assertThat(mvc.get().uri("/api/books/99").accept(MediaType.APPLICATION_JSON))
                .hasStatus(404)
                .bodyText().isEmpty();
        org.mockito.Mockito.verify(catalog).findById(99L);
    }

    @Test
    void rejectsNonNumericIdBeforeLookup() {
        assertThat(mvc.get().uri("/api/books/not-a-number")
                .accept(MediaType.APPLICATION_JSON)).hasStatus(400);
        verifyNoInteractions(catalog);
    }

    @Test
    void rejectsUnacceptableFormatBeforeLookup() {
        assertThat(mvc.get().uri("/api/books/42")
                .accept(MediaType.TEXT_PLAIN)).hasStatus(406);
        verifyNoInteractions(catalog);
    }

    @Test
    void rejectsUnsupportedMethodAndAdvertisesGet() {
        var result = mvc.post().uri("/api/books/42").exchange();
        assertThat(result).hasStatus(405);
        assertThat(result.getResponse().getHeaders("Allow").stream()
                .flatMap(value -> java.util.Arrays.stream(value.split(",")))
                .map(String::trim)
                .toList())
                .contains("GET");
        verifyNoInteractions(catalog);
    }
}
```

```mermaid
flowchart TD
    S["Contract checks"] -->|"controlled inputs"| M["MVC slice"]
    M --> V["Route, binding, status, and JSON"]
    S -->|"real HTTP connection"| T["Running server"]
    T --> H["Startup and full wiring"]
    T -->|"trigger an unhandled lookup exception"| E["Container error dispatch"]
```
1. **Contract checks** with controlled catalog inputs go through the **MVC slice** to exercise hits, misses, and MVC rejections without depending on a database.
2. The **MVC slice** checks **Route, binding, status, and JSON**. It verifies what MVC does with a matched handler and with requests it rejects before invocation.
3. **Contract checks** that need a real HTTP connection go to the **Running server**. Use the sample running on port `8080` or a full application test with a random listening port.
4. A successful HTTP read on the **Running server** checks **Startup and full wiring**. To check **Container error dispatch**, separately make the lookup throw an unhandled exception and assert the `500` response and error body over HTTP.

From a second terminal, send these smoke checks, small manual requests against the running application. `-i` prints the headers as well as the body.

```bash
curl -i -H 'Accept: application/json' http://localhost:8080/api/books/42
curl -i -H 'Accept: application/json' http://localhost:8080/api/books/99
curl -i -H 'Accept: application/json' http://localhost:8080/api/books/not-a-number
curl -i -H 'Accept: text/plain' http://localhost:8080/api/books/42
curl -i -X POST http://localhost:8080/api/books/42
```

Expect `200`, `404`, `400`, `406`, and `405`, respectively. On the first response, check the fields and content type. On the last, check that `Allow` includes `GET` rather than asserting a particular header order. The slice is enough to check the `405` header too; it doesn’t need a socket to verify MVC’s method handling.

For the unhandled `500`, use the temporary failing lookup from **See It Yourself**, or write a running-server test with a catalog bean that throws. Assert `500` and the default JSON error response over HTTP. Simply making a mock throw in the MVC slice does not prove that behavior: the unhandled exception can reach the test caller instead of going through Tomcat’s error dispatch. A real database outage test is only needed later if you want to verify the database driver, connection timeouts, and any application-specific translation of that failure.

**Key points**
- Use the MVC slice to lock down routing, binding, media types, status codes, and the response fields.
- Use a running server to verify the listening port, full application wiring, and container error dispatch.
- Check each failure independently: a miss, invalid ID, unsupported format, unsupported method, and broken lookup mean different things.
