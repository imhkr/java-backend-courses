# HTTP Methods, Status Codes and Headers

On Monday morning, the booking screen asks your API to reserve desk A-17. The server saves the reservation, but the screen stops waiting before the reply arrives. It sends the same request again. Now there are two records for one click.

When replies do arrive, the screen has a different problem: your API returns `200` for both a new reservation and a rejected submission. The screen has to inspect the response to see which happened, then guess the URL of any new record.

You change the contract. A new reservation returns `201 Created` and a `Location` header with its URL. A submission with no desk returns `400 Bad Request`. If no reply arrives at all, the screen reports an unknown outcome instead of assuming the write failed.

Then two people open the same reservation. One moves it to B-04; the other submits an edit based on the old desk. You give each copy a version label and require the screen to send that label with its edit. The second editor now gets a clear rejection instead of silently undoing the first edit.

**An HTTP method states what the client asks the server to do, a status code reports the outcome, and headers are named fields that describe a message or tell the recipient how to handle it.**

## Read the Request and the Response

The *client* sends a request; the *server* handles it and sends a response. A *resource* is something a URL identifies, such as the reservation collection at `/reservations` or one reservation at `/reservations/{id}`, where `{id}` stands for its identifier. A *representation* is the data sent for a resource in a particular format. The same reservation could have JSON and CSV representations, even though this API offers only JSON.

This diagram shows a simple HTTP/1.1 exchange without an informational response or trailers.

```mermaid
flowchart TD
    Request["HTTP/1.1 request line"] --> RequestHeaders["Request headers"]
    RequestHeaders --> RequestBody["Optional request body"]
    RequestBody --> Status["Final HTTP/1.1 status line"]
    Status --> ResponseHeaders["Response headers"]
    ResponseHeaders --> ResponseBody["Optional response body"]
```
1. The **Request line** gives the method, target, and HTTP version. The **Request headers** add details such as the format of the submission.
2. A blank line ends the headers. The **Optional request body** carries content, such as the desk selection. In HTTP/1.1, framing tells the receiver where that content ends. If chunked transfer coding is used, chunk sizes and delimiters are framing, not part of the JSON the application reads.
3. In this exchange, the server reads the submission and sends the **Final status line**, followed by **Response headers**, such as `Location`. An informational response such as `100 Continue` can arrive earlier, before the client sends the body.
4. Another blank line ends the response headers. The **Optional response body** carries the representation or error details when the response has content.

```http
POST /reservations HTTP/1.1
Host: localhost:8080
Content-Type: application/json
Accept: application/json
Content-Length: 15

{"desk":"A-17"}
```

`Host` identifies the host and port being addressed. `Content-Length` counts bytes, 15 here without a trailing newline. `Content-Type` names the *media type*, or format, of this message’s content. `Accept` tells the server which media types the client wants in the response and can express preferences among them. Header names are case-insensitive; whether values are depends on the field.

### Choose the Method by Its Intended Effect

A *safe* method does not ask for a state change. Logging a lookup does not make it unsafe; canceling a booking from a `GET` link does. An *idempotent* method asks for the same intended effect whether the request is applied once or repeatedly. It does not promise identical replies.

| Method | What the client asks for | Safe | Idempotent by method semantics |
| --- | --- | --- | --- |
| `GET` | Retrieve a representation. | Yes | Yes |
| `HEAD` | Ask for the equivalent of a `GET` without response content. The server may omit headers it determines only while generating that content. | Yes | Yes |
| `POST` | Process the submission. Here, create a reservation with a server-assigned ID. | No | No |
| `PUT` | Create or replace the state at the target URL. This API only replaces existing records. | No | Yes |
| `PATCH` | Apply changes described by a patch document. | No | Not guaranteed |
| `DELETE` | Remove the target resource’s association with its URL. | No | Yes |
| `OPTIONS` | Discover communication options for the target. | Yes | Yes |

`PUT` supplies the full desired client-writable state. If reservations had both a desk and a note, a client should not omit the note and expect `PUT` to preserve it. `PATCH` supplies instructions for changing existing state. The media type tells the server how to interpret those instructions:

```http
PATCH /reservations/123 HTTP/1.1
Host: localhost:8080
Content-Type: application/merge-patch+json
Content-Length: 15

{"desk":"B-04"}
```

In JSON Merge Patch, an omitted object member is left alone, `null` removes a member, and an array value replaces the whole array. The server still validates the result: removing a required desk should fail. Setting the desk to a fixed value can be idempotent. JSON Patch instead sends an ordered list of operations with media type `application/json-patch+json`. For a resource with a `notes` array, this document appends one entry each time it is applied:

```json
[
  {"op":"add","path":"/notes/-","value":"Needs a monitor"}
]
```

The same append applied twice adds two entries. Do not assume a `PATCH` is safe to retry just because another patch sets a fixed value. The runnable API below does not implement either patch format.

### Read the Status Before the Body

`1xx` is informational, `2xx` signals success, `3xx` calls for redirection or other handling, `4xx` means the request cannot be fulfilled as sent, and `5xx` means a server or intermediary failed to fulfill it. Not every `3xx` changes the URL: `304 Not Modified` tells a client to reuse a stored representation.

Use the exact status next. `200 OK` can carry a reservation, `201 Created` identifies a newly created resource through `Location` in this API, and `204 No Content` confirms success without a body. `404 Not Found` is not `405 Method Not Allowed`: `405` says the method is unavailable for the target and requires an `Allow` header listing supported methods.

**Key points**
- `Content-Type` describes what you sent; `Accept` describes what you can receive.
- `PUT` supplies replacement state; `PATCH` supplies changes whose retry behavior depends on the operations.
- Idempotence describes the intended effect, not the status or body of each reply.

## Build a Reservation Endpoint

The example stores desk reservations in memory. Each reservation gets a UUID, a server-generated identifier. `desk` is the only client-writable field. The demo does not check desk availability, authenticate users, or keep records across restarts.

A *controller* receives a matched request and declares the response. The store owns the data and the concurrency rule. An *entity tag*, or `ETag`, is an opaque label for a representation. The client sends that label back in `If-Match` to say, “Apply my edit only if this is still the version I read.” That condition on a request is called a *precondition*.

```mermaid
flowchart TD
    Client["Editor"] -->|PUT with If-Match| Controller["Controller"]
    Controller -->|Validated tag and desk| Store["Reservation store"]
    Store -->|Check and conditionally replace atomically| Exists{"Does the record exist?"}
    Exists -->|No| Missing["404 without a write"]
    Exists -->|Yes| Decision{"Does the current tag match?"}
    Decision -->|Yes| Saved["200 with resulting JSON, no ETag"]
    Decision -->|No| Stale["412 without a write"]
```
1. The **Editor** sends `PUT` with the tag from its earlier read. The **Controller** checks the input and gives the **Reservation store** the expected tag and the new desk.
2. The **Reservation store** checks existence and compares the tag in the same atomic operation that can replace the record. Another edit cannot slip between the comparison and the write.
3. A match produces **200 with resulting JSON, no ETag**. A mismatch on an existing record produces **412 without a write**: reload and reconcile before editing again. An absent record produces **404 without a write**.

Use JDK 25 and Maven 3.9 or newer; `mvn -v` shows which JDK Maven actually runs. This lab uses Spring Boot `4.2.0`. The MVC starter name here is for Boot 4; do not use this POM unchanged in a Boot 3 project. Save it as `pom.xml`.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>reservation-http</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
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

Put each Java type in its own file under `src/main/java/com/example/reservations/`. Put the following configuration in `src/main/resources/application.yml`. The `problemdetails` setting enables Spring MVC’s handling of built-in errors as *problem details*: RFC 9457’s standard error format, `application/problem+json`. For example, a rejected desk value can carry `type`, `title`, `status`, `detail`, and `instance`. Clients should use the HTTP status for the outcome and not parse human-readable `detail` to decide what to do.

```yaml
server:
  port: 8080
spring:
  mvc:
    problemdetails:
      enabled: true
```

```java
package com.example.reservations;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ReservationsApplication {
    public static void main(String[] args) {
        SpringApplication.run(ReservationsApplication.class, args);
    }
}
```

The store uses a `ConcurrentHashMap`, which multiple request threads can access. Records are immutable values. The revision increases when the desk changes. A `null` result from `compute` leaves an absent entry absent; an exception from the comparison leaves an existing entry unchanged.

```java
package com.example.reservations;

import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import org.springframework.stereotype.Service;

@Service
public class ReservationStore {
    private final ConcurrentHashMap<UUID, Reservation> reservations =
            new ConcurrentHashMap<>();

    public Reservation create(String desk) {
        while (true) {
            var reservation = new Reservation(UUID.randomUUID(), desk, 1);
            if (reservations.putIfAbsent(reservation.id(), reservation) == null) {
                return reservation;
            }
        }
    }

    public Optional<Reservation> find(UUID id) {
        return Optional.ofNullable(reservations.get(id));
    }

    public Optional<Reservation> replace(UUID id, String expectedTag, String desk) {
        return Optional.ofNullable(reservations.compute(id, (reservationId, current) -> {
            if (current == null) {
                return null;
            }
            // Compare and replace in the same per-key operation.
            if (!current.etag().equals(expectedTag)) {
                throw new StaleEdit();
            }
            return current.desk().equals(desk) ? current
                    : new Reservation(reservationId, desk, current.revision() + 1);
        }));
    }

    public boolean delete(UUID id) {
        return reservations.remove(id) != null;
    }

    public record Reservation(UUID id, String desk, long revision) {
        public String etag() {
            return "\"" + id + "-" + revision + "\"";
        }
    }

    public static class StaleEdit extends RuntimeException {}
}
```

`ResponseEntity` carries status, headers, and an optional body. `consumes` restricts the incoming media type; `produces` declares the response media type. The demo requires one quoted *strong* tag for `PUT`: a strong tag has no `W/` prefix and can be used for `If-Match`'s strong comparison. The demo deliberately rejects tag lists, weak tags, and `*` as unsupported input. A general-purpose implementation should handle the full field grammar; `If-Match: *` tests existence, not whether the client edited the latest revision.

```java
package com.example.reservations;

import java.net.URI;
import java.util.UUID;

import com.example.reservations.ReservationStore.Reservation;
import com.example.reservations.ReservationStore.StaleEdit;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/reservations")
public class ReservationController {
    private final ReservationStore store;

    public ReservationController(ReservationStore store) {
        this.store = store;
    }

    @PostMapping(consumes = MediaType.APPLICATION_JSON_VALUE,
                 produces = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<Reservation> create(@RequestBody ReservationRequest request) {
        var reservation = store.create(requireDesk(request));
        return ResponseEntity.created(URI.create("/reservations/" + reservation.id()))
                .eTag(reservation.etag()).body(reservation);
    }

    @GetMapping(path = "/{id}", produces = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<Reservation> find(@PathVariable("id") UUID id) {
        return store.find(id).map(reservation -> ResponseEntity.ok()
                .eTag(reservation.etag()).body(reservation))
                .orElseGet(() -> ResponseEntity.notFound().build());
    }

    @PutMapping(path = "/{id}", consumes = MediaType.APPLICATION_JSON_VALUE,
                produces = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<Reservation> replace(
            @PathVariable("id") UUID id,
            @RequestHeader(value = HttpHeaders.IF_MATCH, required = false) String tag,
            @RequestBody ReservationRequest request) {
        var desk = requireDesk(request);
        if (tag == null) {
            throw new ResponseStatusException(HttpStatus.PRECONDITION_REQUIRED,
                    "Read the reservation and send its ETag in If-Match");
        }
        if (!tag.matches("\"[!#-~]*\"")) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,
                    "This API accepts one quoted strong tag");
        }
        try {
            return ResponseEntity.of(store.replace(id, tag, desk));
        } catch (StaleEdit exception) {
            throw new ResponseStatusException(HttpStatus.PRECONDITION_FAILED,
                    "The reservation changed after you read it");
        }
    }

    @DeleteMapping("/{id}")
    public ResponseEntity<Void> delete(@PathVariable("id") UUID id) {
        return store.delete(id) ? ResponseEntity.noContent().build()
                : ResponseEntity.notFound().build();
    }

    private static String requireDesk(ReservationRequest request) {
        if (request.desk() == null || request.desk().isBlank()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "desk is required");
        }
        return request.desk();
    }

    public record ReservationRequest(String desk) {}
}
```

The `PUT` returns the updated representation, but does not send a validator: the submitted JSON is transformed into a stored representation with an ID and revision. HTTP does not allow an `ETag` on a successful `PUT` unless the representation data was saved without transformation and the validator reflects that representation. Fetch the item again for the next edit. `DELETE` is unconditional in this demo; if deletion must also reject stale decisions, give it its own atomic `If-Match` check.

Start the app with `mvn spring-boot:run`. The `-i` option prints response headers along with the body.

```bash
base=http://localhost:8080

# Wrong: --data labels the body as form data. Expect 415.
curl -i --data '{"desk":"A-17"}' "$base/reservations"

# Right: --json sets Content-Type and Accept to application/json.
curl -i --json '{"desk":"A-17"}' "$base/reservations"

# Valid JSON, invalid desk. Accept problem details explicitly.
curl -i --json '{"desk":""}' \
  -H 'Accept: application/json, application/problem+json' "$base/reservations"
```

`415 Unsupported Media Type` means the incoming format is unsupported. `406 Not Acceptable` means the API cannot produce a format the caller accepts. A blank desk is neither: the format works, but the submitted value warrants `400`.

**Key points**
- Send `201` and `Location` when a creation gives the caller a new URL.
- An edit precondition belongs in the same atomic operation as the write.
- A success representation and a problem-details response have different media types.

## Under the Hood

Spring MVC performs two jobs worth tracing: it selects a Java method from HTTP request conditions, then translates between HTTP messages and Java values. `@PostMapping` describes a route; it does not read bytes or call the controller.

At startup, `RequestMappingHandlerMapping` builds a registry. A `RequestMappingInfo` holds conditions such as path, method, and media type; a `HandlerMethod` identifies the controller and Java method. Spring combines the class path `/reservations` with each method’s mapping and indexes literal paths for lookup. It does not rescan controller annotations for each request.

Boot creates embedded Tomcat during `onRefresh()` but does not leave its connectors open for traffic there. The port opens when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after the regular non-lazy singleton beans have been built. By then the controller, store, and mapping registry are available.

```mermaid
sequenceDiagram
    participant C as Client
    participant T as Tomcat
    participant D as Dispatcher
    participant M as MVC
    participant R as Controller
    C->>T: Send POST with JSON
    T->>D: Dispatch servlet request
    D->>M: Look up matching route
    M-->>D: Return handler chain
    D->>M: Run handler adapter
    M->>R: Pass decoded request
    R-->>M: Return ResponseEntity
    M->>T: Write status headers and body
    T-->>C: Send committed response
```
1. The **Client** sends the request to **Tomcat**. Tomcat parses the request line and headers and makes the request body available as a stream. It handles HTTP framing, not JSON decoding.
2. **Tomcat** dispatches to the **Dispatcher**, Spring MVC’s `DispatcherServlet`, on a container worker thread. A servlet is a Java component that handles requests through the Jakarta Servlet API. Here it receives an `HttpServletRequest` and an `HttpServletResponse`.
3. In `DispatcherServlet.doDispatch`, the **Dispatcher** asks **MVC** to find a route. `RequestMappingHandlerMapping` checks the registry against the request. It returns a handler chain, which identifies the method and any hooks around it. It has not yet invoked the method.
4. The **Dispatcher** calls **MVC** through `RequestMappingHandlerAdapter`. For `@RequestBody`, `RequestResponseBodyMethodProcessor` selects an `HttpMessageConverter` to read the body. The JSON converter uses Jackson to create the request record.
5. **MVC** invokes the **Controller** with that record. On the same worker thread, the controller checks `desk`, writes to the map, and returns a `ResponseEntity`. The data has changed, but the client has not yet received confirmation.
6. **MVC** uses `HttpEntityMethodProcessor` to apply status and headers and a message converter to write JSON to **Tomcat**’s servlet response. There is no page template to render.
7. **Tomcat** buffers output. Once the response is *committed*, its status and headers cannot change. A flush, a full buffer, or the end of response processing can commit it. If a later body write fails after commitment, Tomcat cannot turn the already committed `201` into a `500`. Commitment does not prove the **Client** received the whole response.

`405` and `415` can arise during mapping, before JSON decoding. Malformed JSON can produce `400` during argument binding, before the controller runs. MVC’s exception resolvers turn these failures into responses. When debugging, first establish which stage rejected the request; a breakpoint in the controller cannot explain a rejection that happened before invocation.

### See It Yourself

Set breakpoints in `DispatcherServlet.doDispatch`, `ReservationController.create`, and `HttpEntityMethodProcessor.handleReturnValue`. Run the command, step over the store call, and compare the `ResponseEntity` at the final breakpoint with the status and headers `curl` prints. Then repeat the form-data request from the previous section: the controller breakpoint should not fire.

```bash
curl --http1.1 -v --json '{"desk":"A-17"}' \
  http://localhost:8080/reservations
```

**Key points**
- Startup builds a registry; requests match against it before a controller runs.
- A message converter decodes the body before invocation and encodes the return value afterward.
- The write, response commitment, and client receipt are separate events.

## Design for Concurrent Edits and Retries

A *lost update* occurs when an edit based on old data overwrites a newer one. Suppose both editors read revision 1. The first sends `If-Match` with the revision 1 tag and moves the desk to B-04. The second sends the same tag with C-12. Its precondition is now false: return `412 Precondition Failed`, leave B-04 intact, and let the editor reload and reconcile. Do not silently fetch a fresh tag and resubmit the old edit. This API returns `428 Precondition Required` if the editor omits the header.

Use `409 Conflict` for a conflict with current resource state that is not a failed HTTP precondition. For example, the tag matches but B-04 is already booked for that time. On an otherwise successful `GET` or `HEAD`, a tag in `If-None-Match` that weakly matches the current representation yields `304` without content. On a create-at-this-URL endpoint, `If-None-Match: *` instead asks the server to write only if the resource does not exist; an existing representation makes that write fail with `412`.

In a database, *optimistic locking* means allowing concurrent reads but accepting a write only if the stored version still matches the expected version. A version field, such as one mapped with `jakarta.persistence.Version`, can back a strong `ETag` if it changes whenever the served representation changes. Comparing the tag in Java is not enough. This SQL uses PostgreSQL prepared-statement parameters: `$1` is the new desk, `$2` is the ID, and `$3` is the expected revision.

```sql
-- Wrong: a prior SELECT and application-side check do not protect this write.
UPDATE reservation SET desk = $1, revision = revision + 1 WHERE id = $2;

-- Right: check the version in the write and inspect the affected row count.
UPDATE reservation SET desk = $1, revision = revision + 1
WHERE id = $2 AND revision = $3;
```

One changed row means the update won. Zero means the row disappeared or the version did not match; distinguish an absent target from a stale edit when your contract calls for it. A database rule that prevents double-booking a desk is separate from a version check on one reservation.

### Make Creation Safe to Replay

A timeout means the client stopped waiting, not that the server rolled back. A *retry* sends another attempt. An *idempotency key* is a caller-supplied identifier for one intended operation. The server can use it to *deduplicate* retries: recognize the same operation and return its recorded result without creating another reservation.

```mermaid
flowchart TD
    Attempt["POST with operation key"] --> Claim{"Result of the unique-key insert"}
    Claim -->|Key claimed| Write["Write reservation and saved response"]
    Write --> Commit["Commit both together"]
    Commit --> Reply["Return saved 201 and Location"]
    Claim -->|Committed conflict| Compare{"Does the saved input match?"}
    Claim -->|Wait fails| Retry["Return a documented retryable outcome"]
    Compare -->|Yes| Reply
    Compare -->|No| Conflict["Reject key reuse"]
```
1. **POST with operation key** sends a key on the first attempt as well as retries. **Result of the unique-key insert** is decided by a database uniqueness rule on caller, operation, and key, not by a read followed by an unprotected insert.
2. The winner **Write reservation and saved response** stores the reservation and the result, including an input fingerprint, status, `Location`, and response body or enough immutable data to reproduce it. **Commit both together** means either both writes become durable or neither does.
3. A concurrent loser waits for the conflicting transaction to finish or, if it cannot wait, returns a documented retryable outcome. After a winning commit, **Does the saved input match?** checks that the retry is for the same submission. If the first transaction rolls back, a subsequent attempt can claim the key.
4. For the original success or matching replay, **Return saved 201 and Location**. If the input differs, **Reject key reuse**, for example with `409`. Do not let a key from one caller reveal another caller’s result.

In PostgreSQL, an `INSERT ... ON CONFLICT DO NOTHING` against the unique key can claim it. Under `READ COMMITTED`, if the insert does not claim the key, use a subsequent statement to read the committed result. Do not commit a claim and then perform the reservation write in a separate transaction. A crash before the shared commit leaves neither write; a crash after commit but before the reply leaves both for the retry to find. Document how long keys are retained: after expiry, the service may no longer recognize an old replay. This design covers writes to that database, not an external call made mid-transaction.

```bash
base=http://localhost:8080

# Wrong: --retry alone can resend this POST after a retryable failure.
curl -i --retry 2 --max-time 2 --json '{"desk":"A-17"}' "$base/reservations"

# Right for this demo: one attempt; report an unknown outcome on timeout.
curl -i --max-time 2 --json '{"desk":"A-17"}' "$base/reservations"
```

`--retry-all-errors` broadens the retry policy; it is not what makes replay risky. Under load, slow requests occupy workers, and immediate retries add work when capacity is already tight. Bound retry attempts and total time, and spread delays to avoid synchronized bursts. `429 Too Many Requests` or `503 Service Unavailable` can carry `Retry-After`, as seconds or an HTTP date. That header says when to try again, not whether replay is safe.

**Key points**
- Use `412` for a failed request precondition and `409` for a separate state conflict.
- Enforce the edit’s version check in the same operation that writes the data.
- Claim the idempotency key, write the reservation, and save the outcome in one transaction.

## What HTTP Is NOT

### Not an Error Flag Inside JSON

`200` with `{"error":"desk is required"}` still counts as HTTP success. Use a failure status for the outcome and a problem-details body for useful context. A shell command’s exit status is separate too: plain `curl` can finish an exchange successfully even if the server returns `404`; `curl --fail` makes that HTTP error fail the command.

A status also describes only the action it names. `202 Accepted` says work was accepted for processing, not that it finished. `201` can mean that an approval request was created without implying that a desk was booked. Nor does every response carry content: do not feed `HEAD`, `204`, or `304` responses to a JSON decoder.

### Not Proof That a Caller Has Access

*Authentication* establishes who the caller is; *authorization* decides whether that caller may act on this resource. `Authorization` carries credentials, such as a bearer token. `401 Unauthorized` means the request lacks valid authentication credentials, despite the name. A server generating `401` must send at least one `WWW-Authenticate` challenge applicable to the resource, for example `WWW-Authenticate: Bearer`.

```mermaid
flowchart TD
    Request["Protected reservation request"] --> Identity{"Valid credentials?"}
    Identity -->|No| Challenge["401 with WWW-Authenticate"]
    Identity -->|Yes| Permission{"May this caller access it?"}
    Permission -->|Yes| Proceed["Continue to resource handling"]
    Permission -->|No| Disclosure{"May the caller know it exists?"}
    Disclosure -->|Yes| Forbidden["403 Forbidden"]
    Disclosure -->|No| Hidden["404 Not Found"]
```
1. For a **Protected reservation request**, ask **Valid credentials?** If not, return **401 with WWW-Authenticate** so the caller knows how to authenticate.
2. With valid credentials, ask **May this caller access it?** If yes, **Continue to resource handling**; a lookup can still find that the record is absent.
3. If access is denied, ask **May the caller know it exists?** Use **403 Forbidden** for a known resource the caller cannot access. Use **404 Not Found** if your policy hides its existence; keep the error details consistent with genuine absence.

### Not a Browser Permission Model

A *cookie* is a value a browser can store and send on later requests within its configured scope. `Set-Cookie` sends the value and its rules in a response; `Cookie` carries it back in a later request. A browser may return a session cookie automatically, whereas an API client often sets `Authorization` explicitly.

An *origin* is the combination of scheme, host, and port. Cross-Origin Resource Sharing, or *CORS*, lets a server tell a browser which cross-origin requests it permits. For a cross-origin JSON `PUT` with `If-Match`, a browser can first send a *preflight*: an `OPTIONS` request with the origin, intended method, and non-safelisted header names. Here is an illustrative exchange for a deployment that enables CORS, not a response configured by the lab:

```http
OPTIONS /reservations/123 HTTP/1.1
Host: api.example.com
Origin: https://booking.example.com
Access-Control-Request-Method: PUT
Access-Control-Request-Headers: content-type, if-match
```

```http
HTTP/1.1 204 No Content
Access-Control-Allow-Origin: https://booking.example.com
Access-Control-Allow-Methods: PUT
Access-Control-Allow-Headers: Content-Type, If-Match
Vary: Origin
```

The actual response also needs the applicable CORS headers. If cross-origin JavaScript must read `ETag` or `Location`, expose them on that response with `Access-Control-Expose-Headers: ETag, Location`. `Allow` on a `405` is not a CORS grant, and a successful preflight does not authenticate the caller or authorize the write.

**Key points**
- Use `WWW-Authenticate` on `401`; use `403` for denied access or `404` to conceal existence.
- Problem details explain an HTTP error; they do not replace its status.
- CORS governs browser access across origins, not permission to change a reservation.

## Putting It All Together

Run the lab and simulate two editors that read the same reservation. The second editor must lose the race without losing the first editor’s update.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    C->>A: POST to collection
    A-->>C: 201 with Location
    C->>A: GET item
    A-->>C: 200 with original ETag
    C->>A: PUT B-04 with original tag
    A-->>C: 200 with updated record
    C->>A: PUT C-12 with original tag
    A-->>C: 412 without a write
    C->>A: DELETE item
    A-->>C: 204 without content
```
1. The **Client** posts to the **API** collection. The **API** creates the record and returns `201` with `Location`, so the **Client** does not guess the item URL.
2. The **Client** reads the item. The **API** returns `200` with its `ETag`; both simulated editors use that same original tag.
3. The **Client** submits B-04 with the original tag. It matches, so the **API** writes the edit and returns `200` with the updated record.
4. The **Client** submits C-12 with the same original tag. This time the **API** rejects it with `412` and leaves B-04 unchanged.
5. The **Client** deletes the item. The **API** returns `204` without content.

Use a `curl` version that supports `--json` and `%header{name}`. The lab returns an absolute path on the same host, so the script appends it to `base`. A general HTTP client should resolve `Location` against the request URL.

```bash
#!/usr/bin/env bash
set -euo pipefail

base=http://localhost:8080
location=$(curl -fsS -o /dev/null -w '%header{location}' \
  --json '{"desk":"A-17"}' "$base/reservations")
test -n "$location"
item="$base$location"

tag=$(curl -fsS -o /dev/null -w '%header{etag}' "$item")
test -n "$tag"

# The unchanged representation gives 304, not another JSON body.
curl -si -H "If-None-Match: $tag" "$item"

curl -fsSi -X PUT -H "If-Match: $tag" --json '{"desk":"B-04"}' "$item"
curl -si -X PUT -H "If-Match: $tag" --json '{"desk":"C-12"}' "$item" # 412
curl -fsSi "$item" # Still B-04, with a fresh tag.
curl -fsSI "$item" # HEAD: headers and no body.

curl -si -X PATCH --json '{"desk":"C-12"}' "$item" # 405 and Allow.
curl -si -H 'Accept: text/csv' "$item" # 406 while the record exists.
curl -fsSi -X DELETE "$item"
curl -si "$item" # 404 after deletion.
```

The script leaves `--fail` off the requests that intentionally demonstrate HTTP errors so it can print the response and continue. The important check is not just that the second `PUT` returns `412`: the next `GET` shows B-04, proving the stale edit did not take effect. Test rejected writes by checking the state they were supposed to leave alone.

**Key points**
- Follow `Location` to the new resource and keep its `ETag` with the representation you read.
- Test both the status and the resulting state for rejected writes.
- Document what the caller should do after a stale edit and after an unknown write outcome.
