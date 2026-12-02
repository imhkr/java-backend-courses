# REST API Design

Alex and Blair open the same order in two warehouse dashboards. Alex changes the delivery note to “Use the freight entrance.” Blair, working from the old screen, changes it to “Call on arrival.” Both saves return `200 OK`. The next driver sees only Blair’s note, and neither dashboard knows that Alex’s edit was lost.

The team first tries shorter refresh intervals. That makes stale screens less common, but it can’t close the gap between reading an order and saving an edit. And when a save times out, the dashboard still can’t tell whether the server changed the order or never received the request.

The fix starts with treating the order as a resource: a thing the API gives a stable address. The JSON sent to a dashboard is a representation of that resource, not the database row. The server attaches an HTTP validator, a value a client can send back to say which representation it worked from.

Now both dashboards can read revision 7, but only one can change it to revision 8. The second dashboard gets an explicit rejection and can show the new note alongside the user’s unsaved edit. The server makes that decision at the database write boundary, not by trusting the timing of requests.

**REST API design is the practice of exposing named resources through representations and using HTTP methods, status codes, and headers to tell clients what happened and what they can do next.**

## Design the Contract Around Resources

Use `GET /orders/{orderId}` to read the order and `PATCH /orders/{orderId}` to change its delivery note. The address stays the same because the client is reading and editing the same resource. `PATCH` applies a partial change. By contrast, `PUT` asks the server to create or replace the state at the target address, so it’s a poor fit for a form that only knows one field.

An entity tag, sent in the `ETag` response header, is an opaque validator. The client saves it with the representation and sends it back in `If-Match`. That header expresses a *precondition*: the server may perform the edit only if the condition holds. A strong tag has no `W/` prefix and can be used for an exact comparison; a weak tag can indicate equivalent content but cannot satisfy `If-Match`.

```mermaid
flowchart LR
    Read["Unconditional GET for an existing order"] --> Snapshot["200 with order JSON and ETag"]
    Snapshot --> Edit["PATCH note with If-Match"]
    Edit --> Check{"Precondition holds?"}
    Check -->|Yes| Saved["200 with order and ETag"]
    Check -->|No| Stale["412 with problem details"]
```
1. **Unconditional GET for an existing order** reads the addressed order without asking the server to change it.
2. **200 with order JSON and ETag** gives the client the note to display and the validator to keep with it.
3. **PATCH note with If-Match** sends the proposed note and the validator for the version the user edited.
4. **Precondition holds?** compares the condition against the current order. This path assumes the order exists and the request is otherwise valid.
5. The **Yes** branch returns **200 with order and ETag**, giving the client a fresh basis for its next edit.
6. The **No** branch returns **412 with problem details**, telling the client the edit was not applied and why.

A media type identifies a body format. This endpoint uses `application/vnd.example.order-note-patch+json` for a JSON object containing exactly one field, `deliveryNote`. Enable Jackson's strict duplicate detection with the `JsonMapperBuilderCustomizer` shown in the final section so repeated names are rejected before binding to a map. The field replaces the existing note, and `null` does not clear it. This is not JSON Merge Patch. The response advertises the supported document format in `Accept-Patch`.

```java
package com.example.orders;

import java.util.Map;
import java.util.UUID;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping(path = "/orders", produces = MediaType.APPLICATION_JSON_VALUE)
public class OrderController {
    private static final String NOTE_PATCH =
            "application/vnd.example.order-note-patch+json";

    private final OrderEdits orders;

    public OrderController(OrderEdits orders) {
        this.orders = orders;
    }

    @GetMapping("/{orderId}")
    public ResponseEntity<OrderView> get(@PathVariable("orderId") UUID orderId) {
        return response(orders.find(orderId));
    }

    @PatchMapping(path = "/{orderId}", consumes = NOTE_PATCH)
    public ResponseEntity<OrderView> patch(
            @PathVariable("orderId") UUID orderId,
            @RequestHeader HttpHeaders headers,
            @RequestBody Map<String, Object> patch) {
        if (patch.size() != 1
                || !(patch.get("deliveryNote") instanceof String note)
                || !validNote(note)) {
            throw new OrderProblem(HttpStatus.BAD_REQUEST, "invalid-delivery-note",
                    "Send one nonblank deliveryNote of at most 200 Unicode characters.");
        }

        IfMatch precondition = IfMatch.parse(headers.get(HttpHeaders.IF_MATCH));
        return response(orders.updateNote(orderId, note, precondition));
    }

    private static boolean validNote(String note) {
        return !note.isBlank()
                && note.codePointCount(0, note.length()) <= 200
                && note.codePoints().noneMatch(codePoint -> codePoint == 0
                        || (codePoint >= Character.MIN_SURROGATE
                        && codePoint <= Character.MAX_SURROGATE));
    }

    private static ResponseEntity<OrderView> response(OrderSnapshot order) {
        return ResponseEntity.ok()
                .eTag(order.etag())
                .header("Accept-Patch", NOTE_PATCH)
                .cacheControl(CacheControl.noStore())
                .body(new OrderView(order.id(), order.deliveryNote()));
    }

    public record OrderView(UUID id, String deliveryNote) {}
}
```

Not all failures tell a client to do the same thing. A missing `If-Match` gets `428 Precondition Required`: read the order before editing it. A valid condition that fails gets `412 Precondition Failed`: review the latest representation before trying again. An invalid header or note gets `400 Bad Request`; an unsupported patch format gets `415 Unsupported Media Type`. Once a valid request reaches the service, a missing order gets `404 Not Found`. Reserve `409 Conflict` for a conflict that isn’t a failed HTTP precondition, such as a current order that can no longer be canceled.

`If-Match` supports a list of tags, any one of which can match, and a standalone `*`, which matches any existing representation. The dashboard sends a specific tag because `*` checks existence, not freshness. A comma is legal inside a quoted tag, so splitting the header on commas would be incorrect.

```java
package com.example.orders;

import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.http.HttpStatus;

record IfMatch(boolean anyExisting, Set<String> strongTags) {
    private static final Pattern WILDCARD = Pattern.compile("[ \\t]*\\*[ \\t]*");
    private static final Pattern ENTITY_TAG =
            Pattern.compile("(?:W/)?\"[\\x21\\x23-\\x7E\\x80-\\xFF]*\"");

    static IfMatch parse(List<String> values) {
        if (values == null || values.isEmpty()) {
            throw new OrderProblem(HttpStatus.PRECONDITION_REQUIRED,
                    "if-match-required", "Read the order and send its ETag in If-Match.");
        }

        String field = String.join(",", values);
        if (WILDCARD.matcher(field).matches()) {
            return new IfMatch(true, Set.of());
        }

        Set<String> strongTags = new HashSet<>();
        Matcher tag = ENTITY_TAG.matcher(field);
        int offset = skipWhitespace(field, 0);
        while (offset < field.length()) {
            if (field.charAt(offset) == ',') {
                offset = skipWhitespace(field, offset + 1);
                continue;
            }
            if (!tag.region(offset, field.length()).lookingAt()) {
                throw invalidHeader();
            }
            if (!tag.group().startsWith("W/")) {
                strongTags.add(tag.group());
            }
            offset = skipWhitespace(field, tag.end());
            if (offset < field.length() && field.charAt(offset) != ',') {
                throw invalidHeader();
            }
        }
        return new IfMatch(false, Set.copyOf(strongTags));
    }

    boolean matches(String currentTag) {
        return anyExisting || strongTags.contains(currentTag);
    }

    private static int skipWhitespace(String field, int offset) {
        while (offset < field.length()
                && (field.charAt(offset) == ' ' || field.charAt(offset) == '\t')) {
            offset++;
        }
        return offset;
    }

    private static OrderProblem invalidHeader() {
        return new OrderProblem(HttpStatus.BAD_REQUEST, "invalid-if-match",
                "If-Match must contain quoted entity tags or a standalone wildcard.");
    }
}
```

Problem details are a standard error representation. Give each application error a stable `type` that software can recognize and a human-readable `detail` that you can improve without breaking clients. This advice handles the lesson’s application errors; it does not redefine every error Spring MVC can produce before the controller runs.

```java
package com.example.orders;

import java.net.URI;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice(assignableTypes = OrderController.class)
public class OrderProblemAdvice {
    @ExceptionHandler(OrderProblem.class)
    public ResponseEntity<ProblemDetail> handle(OrderProblem failure) {
        ProblemDetail problem =
                ProblemDetail.forStatusAndDetail(failure.status(), failure.getMessage());
        problem.setType(URI.create("urn:example:orders:" + failure.code()));
        return ResponseEntity.status(failure.status())
                .contentType(MediaType.APPLICATION_PROBLEM_JSON)
                .cacheControl(CacheControl.noStore())
                .body(problem);
    }
}

final class OrderProblem extends RuntimeException {
    private final HttpStatus status;
    private final String code;

    OrderProblem(HttpStatus status, String code, String detail) {
        super(detail);
        this.status = status;
        this.code = code;
    }

    HttpStatus status() {
        return status;
    }

    String code() {
        return code;
    }
}
```

**Key points**
- Use the same resource address for the read and the conditional edit.
- Use `428` for a required but missing precondition and `412` for a condition that failed.
- Treat entity tags and problem types as machine-readable contract values, not display text.

## Make Preconditions Atomic

It isn’t enough to compare the tag and then call the repository. Two request threads can both read revision 7, pass the check, and write in succession. The condition needs to be *atomic* with the write: no competing writer can invalidate the check between those two steps.

```java
package com.example.orders;

import java.util.UUID;
import org.springframework.http.HttpStatus;

final class UnsafeOrderEdits {
    private final JdbcOrderStore store;

    UnsafeOrderEdits(JdbcOrderStore store) {
        this.store = store;
    }

    OrderSnapshot updateNote(UUID orderId, String note, IfMatch precondition) {
        OrderSnapshot observed = store.find(orderId).orElseThrow();
        if (!precondition.matches(observed.etag())) {
            throw new OrderProblem(HttpStatus.PRECONDITION_FAILED, "stale-order",
                    "The order changed. Read it again before editing.");
        }
        return store.updateNote(orderId, note); // Another writer can commit after the check.
    }
}
```

The corrected version uses a transaction, a unit of database work that commits or rolls back together. It reads the order with `SELECT ... FOR UPDATE`, which takes a row lock. A conflicting writer must wait until the lock holder finishes. Just adding `@Transactional` to the unsafe version would not fix it: at PostgreSQL’s default `READ COMMITTED` isolation level, the plain `SELECT` does not acquire that lock.

```mermaid
sequenceDiagram
    participant Alex as Server handling Alex's PATCH
    participant PG as PostgreSQL
    participant Blair as Server handling Blair's PATCH
    Alex->>PG: SELECT order FOR UPDATE
    PG-->>Alex: Return locked row at revision 7
    Alex->>Alex: Match submitted tag to revision 7
    Blair->>PG: SELECT same order FOR UPDATE (waits)
    Alex->>PG: Update note and revision to 8
    PG-->>Alex: Return updated row
    Alex->>PG: Commit and release the lock
    PG-->>Blair: Return locked row at revision 8
    Blair->>Blair: Detect stale tag
    Blair->>PG: Roll back and release the lock
```
1. The server handling Alex’s PATCH asks PostgreSQL to lock the order as part of reading it.
2. PostgreSQL returns revision 7 while the transaction for Alex’s request holds the lock.
3. The service matches Alex’s submitted tag against the ETag derived from the locked row.
4. The server handling Blair’s PATCH requests the same row lock and waits.
5. The service updates the note and revision, and the transaction for Alex’s request commits. The commit makes both changes visible together and releases the lock.
6. PostgreSQL grants the lock to the transaction for Blair’s request and returns the updated row at revision 8.
7. The service detects Blair’s stale tag and throws without updating the row. Spring rolls back and releases the lock before MVC sends `412` to Blair.

```java
package com.example.orders;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class JdbcOrderStore {
    private static final String READ = """
            SELECT id, delivery_note, revision
            FROM orders
            WHERE id = :id
            """;

    private final JdbcClient jdbc;

    public JdbcOrderStore(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    Optional<OrderSnapshot> find(UUID orderId) {
        return select(READ, orderId);
    }

    Optional<OrderSnapshot> lock(UUID orderId) {
        return select(READ + "FOR UPDATE", orderId);
    }

    OrderSnapshot updateNote(UUID orderId, String note) {
        return jdbc.sql("""
                UPDATE orders
                SET delivery_note = :note, revision = revision + 1
                WHERE id = :id
                RETURNING id, delivery_note, revision
                """)
                .param("id", orderId)
                .param("note", note)
                .query(JdbcOrderStore::readRow)
                .single();
    }

    private Optional<OrderSnapshot> select(String sql, UUID orderId) {
        return jdbc.sql(sql)
                .param("id", orderId)
                .query(JdbcOrderStore::readRow)
                .optional();
    }

    private static OrderSnapshot readRow(ResultSet rows, int rowNumber) throws SQLException {
        return new OrderSnapshot(rows.getObject("id", UUID.class),
                rows.getString("delivery_note"), rows.getLong("revision"));
    }
}

record OrderSnapshot(UUID id, String deliveryNote, long revision) {
    String etag() {
        return "\"order-json-v1-" + id + "-" + revision + "\"";
    }
}
```

```java
package com.example.orders;

import java.util.Optional;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderEdits {
    private final JdbcOrderStore store;

    public OrderEdits(JdbcOrderStore store) {
        this.store = store;
    }

    public OrderSnapshot find(UUID orderId) {
        return requireOrder(store.find(orderId));
    }

    @Transactional
    public OrderSnapshot updateNote(UUID orderId, String note, IfMatch precondition) {
        OrderSnapshot current = requireOrder(store.lock(orderId)); // Keep the lock through the write.
        if (!precondition.matches(current.etag())) {
            throw new OrderProblem(HttpStatus.PRECONDITION_FAILED, "stale-order",
                    "The order changed. Read it again before editing.");
        }
        return current.deliveryNote().equals(note) ? current : store.updateNote(orderId, note);
    }

    private static OrderSnapshot requireOrder(Optional<OrderSnapshot> order) {
        return order.orElseThrow(() -> new OrderProblem(HttpStatus.NOT_FOUND, "order-not-found",
                "No order exists at this address."));
    }
}
```

The equality check comes *after* the precondition check. An unchanged note with a current tag returns the same representation and tag without writing. A stale tag still fails even if the requested note happens to match the current one. That distinction keeps the server from presenting someone else’s identical edit as confirmation of this client’s write.

A single conditional `UPDATE` is another good design when the write depends only on a known revision. Put the expected revision in the `WHERE` clause and inspect whether a row was updated. It removes the separate locked read, but a zero-row result alone cannot distinguish a missing row from a stale revision. The locked-read design makes that distinction on the same transaction path and gives the service the current row if it needs to check another rule.

**Key points**
- A transaction does not make a plain read-check-write sequence safe by itself.
- Hold the row lock from the comparison through the write, or make the database perform a conditional write.
- Every writer affecting the representation must maintain its revision, including imports and repair scripts.

## Under the Hood

There are two distinct jobs here. Spring MVC turns an HTTP request into a Java method call and turns the result back into HTTP. Spring’s transaction support makes the service call own the database transaction. The HTTP header itself does not acquire a lock, and the database does not know what an entity tag means.

```mermaid
sequenceDiagram
    participant MVC as MVC
    participant Ctrl as Controller
    participant Tx as Tx proxy
    participant Svc as Order service
    participant TM as JDBC transaction manager
    participant PG as PostgreSQL
    MVC->>Ctrl: Invoke patch
    Ctrl->>Tx: Call updateNote
    Tx->>TM: Start JDBC transaction
    TM->>TM: Prepare and bind connection
    TM-->>Tx: Transaction ready for JDBC work
    Tx->>Svc: Invoke updateNote
    Svc->>PG: Select row for update
    PG-->>Svc: Return locked row
    Svc->>Svc: Compare If-Match
    Svc->>PG: Update note and revision
    PG-->>Svc: Return updated row
    Svc-->>Tx: Return updated order
    Tx->>TM: Commit transaction
    TM->>PG: COMMIT via JDBC
    PG-->>TM: Confirm commit (row lock released)
    TM-->>Tx: Return after transaction cleanup
    Tx-->>Ctrl: Return committed order
    Ctrl-->>MVC: Return ResponseEntity
```
1. **MVC** resolves the request headers, path variable, and JSON body, then invokes `patch` on **Controller**.
2. **Controller** validates the shape of the note, parses `If-Match`, and calls `updateNote` on **Tx proxy**.
3. **Tx proxy** delegates transaction startup to the **JDBC transaction manager**, which prepares a connection for transactional use and binds it to the thread. A separate server-side `BEGIN` round trip is not required before entering the service.
4. **Tx proxy** invokes the real `updateNote` method on **Order service**, now inside the transaction.
5. **Order service** issues the row-locking select against **PostgreSQL** so the value it checks cannot change before it writes.
6. **PostgreSQL** returns the locked row to **Order service**, or waits first if a conflicting transaction owns the lock.
7. **Order service** compares `If-Match` with the ETag derived from the locked row. The diagram follows the matching, changed-note path.
8. **Order service** asks **PostgreSQL** to update the note and increment the revision in one statement.
9. **PostgreSQL** returns the updated row to **Order service** through `RETURNING`; it is not yet committed.
10. **Order service** returns the updated order to **Tx proxy**, not directly to the controller.
11. **Tx proxy** asks the **JDBC transaction manager** to commit. The manager commits through the JDBC connection; PostgreSQL makes the write visible to subsequent `READ COMMITTED` statements and releases the row lock.
12. **PostgreSQL** confirms the commit through JDBC, and the manager returns after transaction cleanup. If the commit throws, the normal success response is not built.
13. **Tx proxy** returns the committed order to **Controller** after transaction cleanup.
14. **Controller** returns a `ResponseEntity` to **MVC**, which writes the status, headers, and JSON body.

### What Spring builds at startup

`RequestMappingHandlerMapping` inspects the controller and registers mappings for the two handler methods. A mapping pairs request conditions, such as the path pattern, HTTP method, and supported body media type, with a `HandlerMethod`: a reference to the bean and method Spring will invoke. Spring builds that registry once; it does not scan annotations afresh for each edit.

Spring’s transaction configuration also arranges for calls to `OrderEdits.updateNote` to pass through `TransactionInterceptor`. The controller gets the proxied bean by constructor injection. The method is public and not final, and the call comes from another bean. Those details matter: a call from one method to another on the same target object does not cross the proxy, so it would not start the transaction shown here.

### What runs for one request

On the servlet request thread, `DispatcherServlet` finds the handler and delegates invocation to `RequestMappingHandlerAdapter`. `ServletInvocableHandlerMethod` coordinates the call. `RequestHeaderMapMethodArgumentResolver` supplies the `HttpHeaders`; `RequestResponseBodyMethodProcessor` reads the `@RequestBody` through an HTTP message converter. In this setup, `JacksonJsonHttpMessageConverter` decodes the JSON into the map. The controller does not run if body conversion fails.

`TransactionInterceptor` hands transaction management to the configured transaction manager. With a JDBC transaction manager, Spring binds a connection for the `DataSource` to the current thread via `TransactionSynchronizationManager`. The manager prepares the connection for transactional use; that does not require a separate SQL `BEGIN` round trip before the first statement. The `JdbcClient` calls go through Spring’s JDBC templates, which use `DataSourceUtils` to reuse the bound connection. That reuse is why the select and update share a database transaction.

PostgreSQL owns the row lock, so it coordinates requests even when they arrive at different application instances. The Java code stays synchronous: if the database waits for the lock, the request is waiting too, and the transaction still occupies a database connection. More request threads cannot make that particular order writable by two transactions at once.

On a stale edit, `OrderProblem` is a runtime exception. The interceptor rolls the transaction back, and `ExceptionHandlerExceptionResolver` finds the advice that produces the `412` problem response. On success, `HttpEntityMethodProcessor` handles the `ResponseEntity` and delegates body writing to the message converter. The commit and the response are separate events: a client can lose the response after the database has accepted the commit.

### See It Yourself

Use the seeded order from the final section. Open a PostgreSQL session, take the row lock, and leave the transaction open while sending a valid `PATCH` from another terminal.

```sql
BEGIN;

SELECT id
FROM orders
WHERE id = '11111111-1111-4111-8111-111111111111'
FOR UPDATE;
```

From a third session, inspect which database processes are waiting and which process is blocking them. On an otherwise idle local database, the waiting query is easy to isolate. Run `ROLLBACK;` in the first session to release the lock without editing the row.

```sql
SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
FROM pg_stat_activity
WHERE datname = current_database()
  AND wait_event_type = 'Lock';
```

**Key points**
- Spring registers handler mappings and creates the transactional proxy at startup.
- The service’s select and update use the same transaction-bound JDBC connection.
- A successful commit precedes response serialization; it does not guarantee delivery to the client.

## Handle Production Failures

A timeout is an unknown outcome, not a negative acknowledgment. The first request might never have reached the server, or it might have committed and lost its response. Automatically fetching a fresh tag and resending the old text is the wrong recovery: it removes the protection against overwriting an intervening edit.

```mermaid
flowchart LR
    Sent["Send PATCH"] --> Received{"Response received?"}
    Received -->|Yes| Status["Handle the HTTP status"]
    Received -->|No| Read["GET current order"]
    Read --> Compare{"Current note matches intent?"}
    Compare -->|Yes| Show["Show current state"]
    Compare -->|No| Review["Review before another edit"]
```
1. **Send PATCH** submits the proposed note with the tag the user actually edited.
2. **Response received?** separates a known server response from a transport failure such as a disconnected socket.
3. On **Yes**, **Handle the HTTP status** means accepting the returned representation on `200` or surfacing a conflict for review on `412`.
4. On **No**, **GET current order** obtains a new representation without performing another write.
5. **Current note matches intent?** compares the latest note with the intended text. It checks present state, not who produced it.
6. On **Yes**, **Show current state** displays the note without claiming that the timed-out request was the one that saved it.
7. On **No**, **Review before another edit** shows what changed and lets the user decide whether to submit a new edit based on the latest version.

### Bound the wait

The row lock is cheap when the transaction is short and the order is rarely edited at the same time. A popular order or a slow transaction changes the picture. Waiting requests occupy connections, and a full connection pool can then delay requests for unrelated orders. Keep the locked section free of network calls, user interaction, and other work that doesn’t need the row.

Set a lock-wait budget from the endpoint’s latency budget. For example, this statement sets a transaction-local PostgreSQL limit. To affect `SELECT ... FOR UPDATE`, it has to run before the select on the same connection, inside the transaction. The value here illustrates the mechanism; it is not a recommendation for every deployment.

```sql
SET LOCAL lock_timeout = '250ms';
```

A lock timeout is not `412`: the service did not get to compare the tag. If you translate a known transient database failure to `503 Service Unavailable`, first let the transaction roll back. Don’t translate every JDBC exception to `503`; a schema error and a lock timeout need different operational responses. Track lock waits and pool acquisition time separately from `412` responses. A rise in `412` can mean overlapping edits or a dashboard that keeps old representations; it isn’t by itself evidence of database saturation.

### Keep validators honest

The example derives a strong tag from the order ID, a representation version, and the stored revision. That works only if a tag is never reused for different representation data at that address. Increment the revision for changes in the response, never recycle an order ID with its old revision, and change the representation version if you change the JSON encoding or layout without changing the stored rows.

The example has one JSON representation and disables server compression. If a gateway adds gzip, don’t reuse the same strong validator for both the compressed and uncompressed representations. Likewise, a response that changes by language or by the caller’s permissions needs validators that distinguish those representations. Plan validator changes across deployments: different application instances serving different representations can otherwise reject each other’s tags during a rollout.

The example uses `Cache-Control: no-store` because a delivery note can contain private instructions. Storage policy and write protection are separate. If another endpoint permits a client cache to store a response but requires checking before reuse, it can use `private, no-cache`. A conditional read using `If-None-Match` can then return `304 Not Modified`; that saves a response body, not a write conflict.

**Key points**
- After an ambiguous write, read and reconcile rather than replaying with a fresh tag.
- Bound lock waits and measure them separately from stale-write rejections.
- A strong tag identifies a representation, not merely a value in a database column.

## What REST API Design Is NOT

### Not a table exposed over HTTP

Use the resources that make sense to clients, not one endpoint per table. An order can combine data from several tables. Conversely, if cancellation requires review and has its own status, an API can model a cancellation request as a resource created by `POST /orders/{orderId}/cancellations`. A `201 Created` response can identify that new request in `Location` without claiming the order is already canceled. The delivery note doesn’t need such a resource: it is one piece of state on the existing order.

### Not permission to edit

Authentication establishes who the caller is. Authorization determines what that caller can do to a specific order. Neither comes from knowing an order ID or an ETag. The example omits both so you can run it locally; don’t expose it as written. In a deployed service, scope reads and locking updates to the caller’s permitted orders before exposing their representations or checking their tags.

```mermaid
flowchart LR
    Request["Order edit request"] --> Access{"Caller may edit order?"}
    Access -->|No| Deny["Deny request"]
    Access -->|Yes| Condition{"Edit precondition holds?"}
    Condition -->|No| Stale["Reject stale edit"]
    Condition -->|Yes| Apply["Apply permitted edit"]
```
1. **Order edit request** identifies the order and the requested change; neither proves the caller can edit it.
2. **Caller may edit order?** checks the authenticated caller’s permission for that order.
3. The **No** branch reaches **Deny request** without revealing whether the supplied tag matches.
4. The **Yes** branch reaches **Edit precondition holds?**, which checks freshness independently of permission.
5. The **No** branch reaches **Reject stale edit** because permission does not entitle the caller to overwrite newer state.
6. The **Yes** branch reaches **Apply permitted edit** because both the permission check and the write condition have passed.

### Not exactly-once execution

A safe method, such as `GET`, does not ask the server to change resource state. An idempotent method has the same intended effect whether a request is sent once or repeated; that does not mean every response is identical. `PATCH` is not inherently idempotent. This particular patch sets a value, and a replay with the old tag cannot silently apply it again after a successful change. Its error response still cannot prove which attempt committed.

If a client must safely retry `POST` to create a cancellation request after losing a response, define a separate deduplication contract. For example, accept a client-generated idempotency key, scope it to the caller and operation, and store it with the request fingerprint and creation result. A fingerprint is a stable way of comparing the relevant request content. Persist both the key record and the creation in the same transaction, and reject reuse of the key for different content. That contract costs storage and requires an explicit retention period; an ETag is not a substitute for it.

**Key points**
- Model what clients need to address and inspect, not how your tables are arranged.
- Check permissions independently of edit preconditions.
- Use a dedicated deduplication contract when callers need to recover a specific creation result.

## Putting It All Together

Run the examples in a Java 25, Spring Boot 4.2.0 project with `spring-boot-starter-webmvc`, `spring-boot-starter-jdbc`, and the `org.postgresql:postgresql` driver. Put the Java sources in the `com.example.orders` package, with each public type in its own matching file. Start with an empty local `course` database that the `course` role can write to, and set `ORDERS_DB_PASSWORD` before launching the application.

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

Enable strict duplicate detection on the Jackson 3 mapper that Boot gives to the JSON message converter:

```java
package com.example.orders;

import org.springframework.boot.jackson.autoconfigure.JsonMapperBuilderCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import tools.jackson.core.StreamReadFeature;

@Configuration(proxyBeanMethods = false)
public class JsonConfig {
    @Bean
    JsonMapperBuilderCustomizer strictDuplicateDetection() {
        return builder -> builder.enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION);
    }
}
```

Use this local `src/main/resources/application.yml`. SQL initialization is enabled for the exercise; use your deployment’s schema migration process for production.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/course
    username: course
    password: ${ORDERS_DB_PASSWORD}
  sql:
    init:
      mode: always
server:
  compression:
    enabled: false
```

Put the following in `src/main/resources/schema.sql`. Restarting the app does not reset an edited note.

```sql
CREATE TABLE IF NOT EXISTS orders (
    id uuid PRIMARY KEY,
    delivery_note varchar(200) NOT NULL,
    revision bigint NOT NULL CHECK (revision >= 0)
);

INSERT INTO orders (id, delivery_note, revision)
VALUES ('11111111-1111-4111-8111-111111111111', 'Use the main entrance', 7)
ON CONFLICT (id) DO NOTHING;
```

```mermaid
flowchart LR
    Seed["Seed order"] --> Read["Read order twice"]
    Read --> Edit["Send two edits"]
    Edit --> Check["Check HTTP responses"]
    Check --> Stored["Check stored note"]
```
1. **Seed order** creates one known row at revision 7 with a note neither client intends to keep.
2. **Read order twice** simulates two dashboards that took independent snapshots before either edited the order.
3. **Send two edits** submits different notes, each with its original tag. Sending them in order makes the HTTP test repeatable.
4. **Check HTTP responses** verifies that the first edit gets `200` and the second gets `412`.
5. **Check stored note** verifies with a final read that the rejected edit did not replace the accepted one.

Start the service, then run this from a separate terminal against the freshly seeded row:

```bash
set -eu

order_id=11111111-1111-4111-8111-111111111111
url="http://localhost:8080/orders/${order_id}"
patch_type='application/vnd.example.order-note-patch+json'

read_tag() {
    curl -fsS -D - -o /dev/null "$url" |
        awk 'tolower($1) == "etag:" { sub(/\r$/, "", $2); print $2 }'
}

alex_tag=$(read_tag)
blair_tag=$(read_tag)
test -n "$alex_tag"
test "$alex_tag" = "$blair_tag"

curl -sS -i -X PATCH "$url" \
    -H "Content-Type: $patch_type" -H "If-Match: $alex_tag" \
    --data '{"deliveryNote":"Use the freight entrance"}'

curl -sS -i -X PATCH "$url" \
    -H "Content-Type: $patch_type" -H "If-Match: $blair_tag" \
    --data '{"deliveryNote":"Call on arrival"}'

curl -fsS -i "$url"
```

The first edit returns a tag for revision 8 and the freight entrance note. The second returns `412` with problem type `urn:example:orders:stale-order`. The final read still shows the freight entrance note. This run verifies the contract for an already-stale edit; it does not exercise simultaneous writes. Use the held-lock experiment to observe waiting, and test overlapping writes against PostgreSQL when you automate the invariant that two different edits made from the same revision cannot both succeed.

**Key points**
- Verify final state as well as HTTP status; a rejection is only useful if the write did not happen.
- Test stale requests and overlapping transactions separately.
- Keep the guarantee consistent from the first `ETag` through the database commit and the client’s recovery path.
