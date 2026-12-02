# The Strangler Fig Migration

The Orders monolith takes payments, processes shipments, and answers `GET /api/orders/{orderId}/status`. The customer dashboard calls that endpoint whenever someone checks a delivery. Its traffic spikes after shipment notifications go out, just as warehouse updates are making the same application busy.

You want to scale status reads separately. Replacing the entire Orders application to get there would put payments and shipping at risk, even though neither needs to move. You also cannot ask every dashboard client to switch URLs on release day.

Instead, keep the public URL and put a small routing component in front of that one operation. At first it sends every status request to the monolith. A new service builds its own copy of the status data while customers continue to get their answers from the old code.

Once the new service can answer the same requests with acceptable freshness, move a group of customers to it. If the new answers are wrong, send that group back to the old route. The monolith still records shipments, so moving the reads back does not require recovering any writes.

**A strangler fig migration replaces bounded pieces of a live system one at a time, keeping a stable caller-facing interface and retiring each old path only after its replacement is proven.**

## Choose a Slice You Can Move

A *slice* is a piece of behavior you can route, verify, and retire independently. Here it is one operation: fetch the shipping status of one order for its customer. It is not “move the Orders package” or “copy the Orders database.” Creating the order, recording payment, and accepting a shipment update all stay where they are.

The public *contract* is what callers can rely on. The example uses a UUID order ID, bearer authentication, and a JSON response with `orderId` and `status`. A request for another customer's order gets the same `404` as a request for an order that does not exist. Responses are not cacheable. The dashboard accepts a short delay before a shipment appears; a caller that requires an immediate read after a write is not part of this cut.

A *routing seam* is a point where you can change which implementation serves an operation without making the caller change. The existing entry point sends the status operation to a small Spring MVC component called the **Status router**. It still sends the other operations straight to the monolith. Deploy the seam in legacy mode first: that lets you find routing and authentication mistakes before you introduce a second source of answers.

```mermaid
flowchart LR
    A["Dashboard"] --> B["Entry point"]
    B -->|status read| C["Status router"]
    B -->|other operations| D["Monolith"]
    C -->|LEGACY| D
    C -->|PROJECTION| E["Status service"]
    D --> F["Orders DB"]
    E --> G["Status DB"]
```
1. The **Dashboard** keeps making requests to the **Entry point** at the same public address.
2. The **Entry point** sends the status read to the **Status router**, the one place where the implementation can change.
3. The **Entry point** sends other operations to the **Monolith**. Moving the status read does not change the payment or shipment paths.
4. In `LEGACY` mode, the **Status router** sends the status read to the **Monolith**, which uses the **Orders DB** for its authoritative records.
5. In `PROJECTION` mode, the **Status router** sends the status read to the **Status service**, which answers from the **Status DB** rather than querying the **Orders DB** on the request path.

A *projection* is a copy shaped for a particular read. The Status DB needs the order ID, owner, status, and enough information to tell which update is newer. It does not need a payment record or the customer's shipping address. The monolith is still the *write authority*: it decides which status changes are valid and commits them. The projection reports those decisions; it does not make them.

This is a good first cut because it moves a measurable load without moving the authority to change business state. It is a poor cut if nearly every status request must see the very latest write, or if the actual bottleneck is the work of recording shipments. In those cases, the copy and the network hop may add cost without solving the problem.

**Key points**
- Choose a slice by caller-visible behavior, not by packages or tables.
- Introduce the routing seam before moving production traffic to the new implementation.
- Separate the decision to move reads from the decision to move writes.

## Build the Route and the Read Model

The sample uses separate Spring Boot applications for the router and the status service. The router uses `spring-boot-starter-webmvc` and `spring-boot-starter-restclient`. The status service uses `spring-boot-starter-webmvc`, `spring-boot-starter-jdbc`, and the PostgreSQL JDBC driver. The snippets show the migration code: keep the existing security configuration on both backends. Both must validate the token and expose the same verified customer identifier as the authenticated principal name.

### Route to One Backend

In the router's `application.yml`, start with `LEGACY`. The URLs are for a local exercise. In production, keep both backends private and use authenticated TLS when forwarding credentials.

```yaml
server:
  port: 8080
migration:
  status:
    target: LEGACY
    legacy-base-url: http://localhost:8081
    projection-base-url: http://localhost:8082
```

Build one `RestClient` for the selected destination when the router starts. The client cannot pick a destination through a request header or query parameter. The router copies the small response body and the headers this contract needs; it does not try to be a general-purpose HTTP proxy.

```java
package com.example.statusfacade;

import java.net.http.HttpClient;
import java.time.Duration;
import java.util.List;
import java.util.UUID;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestClient;

@RestController
public class StatusRouter {

    public enum Target {
        LEGACY, PROJECTION
    }

    private static final String STATUS_PATH = "/api/orders/{orderId}/status";
    private static final int MAX_BODY_BYTES = 16_384;
    private static final List<String> RESPONSE_HEADERS = List.of(
            HttpHeaders.CONTENT_TYPE,
            HttpHeaders.WWW_AUTHENTICATE,
            HttpHeaders.RETRY_AFTER);

    private final RestClient destination;

    public StatusRouter(
            RestClient.Builder builder,
            @Value("${migration.status.target}") Target target,
            @Value("${migration.status.legacy-base-url}") String legacyBaseUrl,
            @Value("${migration.status.projection-base-url}") String projectionBaseUrl) {
        String baseUrl = switch (target) { // Select once, not after a failed request.
            case LEGACY -> legacyBaseUrl;
            case PROJECTION -> projectionBaseUrl;
        };
        HttpClient httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(250))
                .followRedirects(HttpClient.Redirect.NEVER)
                .build();
        var requestFactory = new JdkClientHttpRequestFactory(httpClient);
        requestFactory.setReadTimeout(Duration.ofMillis(700));
        this.destination = builder.baseUrl(baseUrl).requestFactory(requestFactory).build();
    }

    @GetMapping(STATUS_PATH)
    public ResponseEntity<byte[]> status(
            @PathVariable("orderId") UUID orderId,
            @RequestHeader(name = HttpHeaders.AUTHORIZATION, required = false)
            String authorization) {
        if (authorization == null || authorization.isBlank()) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .header(HttpHeaders.WWW_AUTHENTICATE, "Bearer")
                    .cacheControl(CacheControl.noStore())
                    .build();
        }

        try {
            return destination.get()
                    .uri(STATUS_PATH, orderId)
                    .accept(MediaType.APPLICATION_JSON)
                    .header(HttpHeaders.AUTHORIZATION, authorization)
                    .header(HttpHeaders.ACCEPT_ENCODING, "identity")
                    .exchange((request, upstream) -> {
                        String encoding = upstream.getHeaders()
                                .getFirst(HttpHeaders.CONTENT_ENCODING);
                        if (upstream.getStatusCode().is3xxRedirection()
                                || (encoding != null && !"identity".equalsIgnoreCase(encoding))) {
                            return badGateway();
                        }

                        byte[] body = upstream.getBody().readNBytes(MAX_BODY_BYTES + 1);
                        if (body.length > MAX_BODY_BYTES) {
                            return badGateway();
                        }

                        var response = ResponseEntity.status(upstream.getStatusCode())
                                .cacheControl(CacheControl.noStore());
                        for (String name : RESPONSE_HEADERS) {
                            List<String> values = upstream.getHeaders().get(name);
                            if (values != null) {
                                response.header(name, values.toArray(String[]::new));
                            }
                        }
                        return response.body(body.length == 0 ? null : body);
                    });
        } catch (ResourceAccessException failure) {
            return badGateway(); // Report transport failure without switching backends.
        }
    }

    private static ResponseEntity<byte[]> badGateway() {
        return ResponseEntity.status(HttpStatus.BAD_GATEWAY)
                .cacheControl(CacheControl.noStore())
                .build();
    }
}
```

`exchange` lets the router inspect the upstream response directly. That matters because a `404` is an answer, not a reason to ask the other backend. This adapter assumes a small JSON contract with no redirects, compression, or conditional requests. If the existing endpoint depends on those features, preserve them with a proxy designed for that contract rather than silently dropping them.

### Populate the Projection Without Gaps

A *backfill* loads existing records into a new store. It is not enough on its own: the warehouse can record a shipment while the copy is running. The example uses a *change journal*, a durable table in the Orders DB. The monolith writes the order change and its journal entry in the same database transaction, so either both commit or neither does. A feed delivers those committed entries to the *projector*, the worker that applies them to the Status DB.

```mermaid
flowchart TD
    A["Monolith transaction"] --> B["Orders table"]
    A --> C["Change journal"]
    B --> D["Backfill"]
    C --> E["Projector"]
    D --> F["Revision check"]
    E --> F
    F -->|missing or newer| G["Write projection row"]
    F -->|equal or older| H["Keep stored row"]
```
1. The **Monolith transaction** updates the **Orders table** and appends to the **Change journal** in one commit. A rolled-back shipment must not appear in the feed.
2. The **Backfill** reads existing status records from the **Orders table**. It includes each record's revision, a number the monolith increases when that order's projected state changes.
3. The **Projector** consumes committed entries from the **Change journal**. Each entry carries the new projected state and its revision, so the worker does not need to fetch the rest of the order.
4. Both the **Backfill** and the **Projector** use the **Revision check** in the same SQL statement that would change the destination row. Neither checks in one request and writes in another.
5. **Write projection row** inserts a missing row or replaces it with a strictly newer revision. **Keep stored row** leaves an equal or newer stored revision alone, so replays and late backfill rows cannot overwrite newer state.

Before starting the source snapshot, obtain a resumable position from the committed feed and ensure the feed retains everything from that position until you catch up. The snapshot and feed can overlap; they must not leave a gap. Do not substitute `MAX(id)` from a journal table for a reliable feed position: a transaction can allocate a smaller ID and commit later. Advance the consumer's durable position only after the corresponding projection changes commit. A crash between committing the rows and saving the position can then cause replay, not loss.

Here is the target schema and the write rule as a PostgreSQL prepared statement. The backfill and projector both bind the same five values. A deletion is represented by a *tombstone*, a row marked deleted that retains its revision so a late event cannot recreate a visible order.

```sql
CREATE TABLE order_status_projection (
    order_id uuid PRIMARY KEY,
    customer_subject text NOT NULL,
    status text NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    deleted boolean NOT NULL DEFAULT false
);

PREPARE apply_status (uuid, text, text, bigint, boolean) AS
INSERT INTO order_status_projection AS stored
    (order_id, customer_subject, status, revision, deleted)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (order_id) DO UPDATE
SET customer_subject = EXCLUDED.customer_subject,
    status = EXCLUDED.status,
    revision = EXCLUDED.revision,
    deleted = EXCLUDED.deleted
WHERE stored.revision < EXCLUDED.revision; -- Reject stale and duplicate input.
```

The status service uses its own `application.yml` and a database account with read access only. The projector uses separate write credentials. Provision the schema before bringing up readers.

```yaml
server:
  port: 8082
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/order_status
    username: ${STATUS_DB_USER}
    password: ${STATUS_DB_PASSWORD}
```

The order ID identifies the row, but it does not authorize access. The query also matches the authenticated customer and excludes deleted rows. This example assumes the order's customer does not change. If access can be revoked and must disappear immediately, a lagging projection alone cannot enforce that rule.

```java
package com.example.statusread;

import java.security.Principal;
import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ProjectionStatusController {

    private final JdbcClient jdbc;

    public ProjectionStatusController(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @GetMapping(path = "/api/orders/{orderId}/status",
            produces = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<OrderStatusResponse> findStatus(
            @PathVariable("orderId") UUID orderId, Principal principal) {
        if (principal == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }

        var result = jdbc.sql("""
                SELECT order_id, status
                FROM order_status_projection
                WHERE order_id = :orderId
                  AND customer_subject = :subject
                  AND NOT deleted
                """)
                .param("orderId", orderId)
                .param("subject", principal.getName()) // Use the verified identity.
                .query((row, rowNumber) -> new OrderStatusResponse(
                        row.getObject("order_id", UUID.class), row.getString("status")))
                .optional();

        return ResponseEntity.of(result);
    }

    public record OrderStatusResponse(UUID orderId, String status) {
    }
}
```

**Key points**
- Start the router in legacy mode and select exactly one configured backend.
- Combine a backfill with a retained feed; a backfill alone loses concurrent changes.
- Apply revisions atomically and enforce authorization at the service that serves the data.

## Under the Hood

There are two separate timelines: startup builds the route and the clients; a request uses what startup built. The route does not wait for a database query, a health check, or a failed call to decide where to send traffic.

At startup, Spring resolves the router's `@Value` placeholders from the application environment and converts `migration.status.target` to the `Target` enum. The controller constructor uses that value to build a `RestClient` with a fixed base URL and a `JdkClientHttpRequestFactory`. That factory holds the JDK `HttpClient`, which is reused across requests. Building the client does not establish that the backend is healthy or that it has caught up with the monolith. Spring MVC's `RequestMappingHandlerMapping` also registers the controller method against its method and path pattern. In the status service, a separate application registers its own mapping and constructs its own JDBC infrastructure.

The following trace is for a valid, authenticated request in `PROJECTION` mode. In `LEGACY` mode the first two calls are the same; the router instead calls the monolith, and the Status DB is not involved.

```mermaid
sequenceDiagram
    participant UI as Client
    participant MVC as Facade MVC
    participant RT as Status router
    participant SEC as Status security filter chain
    participant READ as Status MVC
    participant DB as Status DB
    UI->>MVC: GET order status
    MVC->>RT: Call status
    RT->>SEC: GET with bearer token
    SEC->>READ: Continue to MVC after authentication
    READ->>DB: Query by ID and subject
    DB-->>READ: Return row or no row
    READ-->>RT: Send HTTP response
    RT-->>MVC: Return status and bytes
    MVC-->>UI: Send HTTP response
```
1. **Client** sends the status `GET` to **Facade MVC**. The public URL does not identify the selected backend.
2. **Facade MVC** selects the registered handler, converts the path segment to a UUID, and calls `status` on **Status router**. A malformed UUID does not reach the backend.
3. **Status router** expands the fixed URI template and calls **Status MVC** with the bearer token. The call is synchronous from the router's point of view: the request thread waits for the result.
4. The **Status security filter chain** validates the bearer token before the request reaches **Status MVC**. MVC invokes the controller, which asks **Status DB** for a non-deleted row matching both the order ID and the authenticated customer.
5. **Status DB** returns a visible row or no row. A missing order, another customer's order, and a deleted order all produce no match.
6. **Status MVC** sends an HTTP response to **Status router**: `200` with a JSON body for a match, or `404` for no match.
7. **Status router** returns the status and bounded body bytes to **Facade MVC**. It does not deserialize the JSON or make a second backend call on `404`.
8. **Facade MVC** writes the response to **Client**. The client sees the same contract even though the answer came from a different store.

On the incoming servlet request, `DispatcherServlet#doDispatch` asks the handler mappings for a match. `RequestMappingHandlerAdapter` invokes the selected method after resolving its arguments. `PathVariableMethodArgumentResolver` handles the order ID and the conversion to `UUID`; `RequestHeaderMethodArgumentResolver` supplies the authorization header. A `@GetMapping` lives in Spring MVC's mapping registry, not in a network router: the servlet application has already accepted the request before that mapping runs.

On the outbound call, `JdkClientHttpRequestFactory` connects Spring's client API to the JDK's HTTP client. The `exchange` callback reads the response while it is open; Spring closes it when the exchange finishes. The JDK client manages network I/O, but that does not release the servlet request thread waiting in `status`. The status service has its own request thread and, during the query, uses a connection from its own database pool. There is no shared thread or transaction across the HTTP hop.

On the database path, `JdbcClient` uses Spring's named-parameter JDBC support to turn `:orderId` and `:subject` into bound JDBC parameters. `JdbcTemplate` executes the prepared statement using a connection from the data source. Under PostgreSQL's default Read Committed isolation, the query sees projection changes committed before the statement began. It does not see a warehouse update merely because that update has committed to the Orders DB. The feed and projector still have to deliver and commit the corresponding row.

When the controller returns, `HttpEntityMethodProcessor` handles the `ResponseEntity`. The status service uses its Jackson JSON message converter to write the record; the router uses `ByteArrayHttpMessageConverter` to write the bytes it received. Spring MVC therefore runs on both sides, but JSON is serialized only at the backend in this path.

### See It Yourself

In a disposable database, run the schema and `PREPARE` statement, then execute these statements in the same `psql` session. They simulate a shipment arriving before an older backfill row.

```sql
EXECUTE apply_status(
    '00000000-0000-4000-8000-000000000042', 'customer-42', 'SHIPPED', 18, false);
EXECUTE apply_status(
    '00000000-0000-4000-8000-000000000042', 'customer-42', 'PAID', 17, false);

SELECT status, revision
FROM order_status_projection
WHERE order_id = '00000000-0000-4000-8000-000000000042';
```

The query returns `SHIPPED` at revision `18`. Start the router with `--migration.status.target=PROJECTION`, set `TOKEN` to a local test token whose principal name is `customer-42`, and call the public route:

```bash
curl --include \
  --header "Authorization: Bearer ${TOKEN:?Set a local test token}" \
  http://localhost:8080/api/orders/00000000-0000-4000-8000-000000000042/status
```

Set breakpoints in `StatusRouter#status` and `ProjectionStatusController#findStatus`. The router breakpoint hits first. After you resume it, the status-service breakpoint hits while the router is still waiting. Repeat with a valid token for a different customer and check for `404`, not a different representation of the order.

**Key points**
- Startup constructs the route; each request uses the already selected destination.
- The extra HTTP hop holds a waiting request thread even when network I/O uses other threads.
- A committed projection read can be internally consistent and still be behind the monolith.

## Cut Over Without Hiding Failures

Run the new service before it answers public requests. A *shadow check* asks the new service to answer selected reads without using those answers for customer traffic. Keep these checks bounded and off the customer request path. Compare authorization and missing-order behavior as well as status values. For value comparisons, account for the revision: two answers taken on either side of a legitimate shipment update are not evidence of a mapping bug.

A *pilot* moves a defined group of customers to the new route. With the startup setting in this lesson, the entry point can send that group to a separate router deployment configured for `PROJECTION`, while the rest use a deployment configured for `LEGACY`. Keep group assignment stable. Mixing both settings at random in one pool can make a customer's status appear to move backward between refreshes.

```mermaid
stateDiagram-v2
    [*] --> Legacy
    Legacy --> Shadow: start bounded checks
    Shadow --> Legacy: checks fail
    Shadow --> Pilot: readiness gates pass
    Pilot --> Legacy: rollback trigger
    Pilot --> Projection: expand cohort
    Projection --> Legacy: rollback window open
```
1. **Legacy** starts with all customer status reads served by the monolith.
2. **Shadow** adds bounded comparisons while the customer answers still come from **Legacy**.
3. If checks fail, return to **Legacy** and fix the new path without changing customer traffic.
4. When the readiness gates pass, **Pilot** moves a defined customer group to the projection and leaves everyone else on the monolith.
5. If the **Pilot** hits a rollback trigger, it returns that group to **Legacy** using the routing control.
6. If the pilot holds up, **Projection** serves all public status reads after the cohort expands.
7. While the rollback window is open, **Projection** can still return traffic to **Legacy** because the old handler is available and its data remains current.

### Do Not Turn Every Error Into a Second Call

This is the wrong way to make the pilot feel safe. `retrieve()` treats error statuses such as `403` and `404` as exceptions by default, so the catch block below does not distinguish a transport failure from an intentional answer.

```java
package com.example.statusfacade;

import java.util.UUID;

import org.springframework.http.HttpHeaders;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

public class FallbackStatusRead {

    private final RestClient projection;
    private final RestClient legacy;

    public FallbackStatusRead(RestClient projection, RestClient legacy) {
        this.projection = projection;
        this.legacy = legacy;
    }

    public byte[] read(UUID orderId, String authorization) {
        try {
            return request(projection, orderId, authorization);
        } catch (RestClientException failure) { // Wrong: also catches valid HTTP errors.
            return request(legacy, orderId, authorization);
        }
    }

    private byte[] request(RestClient client, UUID orderId, String authorization) {
        return client.get()
                .uri("/api/orders/{orderId}/status", orderId)
                .header(HttpHeaders.AUTHORIZATION, authorization)
                .retrieve()
                .body(byte[].class);
    }
}
```

Under load, that code can spend most of a request's time budget waiting for the projection and then make the monolith do the work anyway. During a broad outage it sends many such requests back together. It also conceals defects: a projection that incorrectly denies access can look healthy because the second backend answers. The `StatusRouter` makes one application-level call to the selected backend. It forwards the status and bounded body of a supported response, including a `404`, but returns `502` for redirects, unsupported content encodings, or oversized bodies. Rollback changes future routing for the cohort; it is not an exception handler.

Similarly, never let arrival order stand in for source order. The following statement would turn the test order from `SHIPPED` back to `PAID`, even though the order ID is correct.

```sql
UPDATE order_status_projection
SET status = 'PAID', revision = 17
WHERE order_id = '00000000-0000-4000-8000-000000000042';
-- Wrong: matching a row does not prove the incoming revision is newer.
```

The guarded `ON CONFLICT` statement rejects that update. Keep revisions across backfills and replays, and do not remove tombstones while an older input can still be applied. If retention rules require deleting customer fields sooner, retain only the revision information needed to prevent resurrection.

### Use Evidence to Open and Close the Rollback Window

Measure success from the caller's side. During the pilot, compare status codes and response times for legacy and projection traffic. Track source-to-projection delay as well: a fast `200` can still be stale. For example, a team might require 99 percent of measured status changes to become visible within two seconds. That is an example rollout gate, not a guarantee that every update will meet it. If there is no incoming traffic, an old last-event timestamp cannot tell you whether the pipeline is broken or just idle. Track committed progress and run a known test change periodically to check that the path is moving.

Watch the resources that can saturate first: router request threads, backend request threads, and connections in the status service's database pool. The sample's connect and read timeouts are local settings, not an end-to-end deadline. Queueing before the router runs and processing after a backend reply also consume time. Test a slow backend as well as an unreachable one, and rehearse moving the entire cohort back while the monolith is handling its normal write load.

This sample reads the route setting at startup. Editing a configuration file does not change an already constructed router. Use the entry point to move a cohort between prepared deployments, or account for mixed settings while instances are replaced. Pick the rollback trigger and the person who can act before the pilot begins. An authorization mismatch calls for a different response from a small increase in latency; decide both in advance.

**Key points**
- Compare answers off the customer path before piloting a stable cohort.
- Roll back with a routing change, not a hidden second request.
- Gate expansion on correctness, freshness, and resource capacity, not just `200` responses.

## What the Strangler Fig Migration Is NOT

```mermaid
flowchart TD
    A["Migration proposal"] --> B["One replacement release"]
    A --> C["Two active write owners"]
    A --> D["Old path kept indefinitely"]
    A --> E["One slice moved and retired"]
```
1. A **Migration proposal** should identify the smallest behavior to move, how to reverse the cut, and when its old implementation can be deleted.
2. **One replacement release** keeps the full change coupled to a single launch, even if the replacement took months to build.
3. **Two active write owners** leave both implementations able to decide the same business outcome. The read projection in this lesson does not do that.
4. **Old path kept indefinitely** adds a second implementation without taking the first one out of service. Temporary overlap needs a retirement condition.
5. **One slice moved and retired** describes the intended result: the new path serves the slice, the old path is gone, and unrelated behavior can remain in the monolith.

### A Rewrite Behind the Same Hostname

Building the entire replacement next to the monolith and switching every route on one day is a rewrite with a cutover. A common hostname does not make it incremental. In this lesson you can ship the seam, verify one operation, and remove one old handler without changing how the warehouse records a shipment.

### A Second Authority for the Same Order

Copying status into another database is not the same as giving that service permission to change status. If a later slice moves shipment commands, plan an ownership handoff: stop the old writer from accepting changes, reconcile through its last committed change, and then let the new writer accept them. Once the new writer has accepted changes, switching HTTP traffic back does not copy those changes home. That rollback requires its own data plan.

### A Permanent Duplicate Implementation

Keep the legacy reader long enough to make rollback credible, not long enough to forget why it exists. If an internal job still calls it, move the job or explicitly keep that dependency in scope before deleting the handler. The stable public URL can remain indefinitely; two independently maintained implementations of the same read should not.

**Key points**
- Incrementality comes from moving and retiring slices independently.
- A projection is not a second write authority.
- Keep the overlap until you can retire it safely, then remove it deliberately.

## Putting It All Together

The first release moves no business behavior: add the routing seam and prove the old endpoint still behaves as before. The next release makes the new query answerable: start the retained feed, backfill the projection, and verify both converge. Only then move customer reads, first in a pilot and then for everyone covered by the contract.

The end state for this slice is not “the monolith is gone.” It is “the monolith no longer serves public status reads.” The warehouse still writes to Orders, and the feed remains necessary. Draw that dependency explicitly so no one mistakes deleting the old controller for permission to turn off the journal.

```mermaid
flowchart LR
    A["Dashboard"] --> B["Public status route"]
    B --> C["Status service"]
    C --> D["Status DB"]
    E["Monolith writer"] --> F["Orders DB"]
    F --> G["Committed change feed"]
    G --> H["Projector"]
    H -->|revision-guarded writes| D
```
1. The **Dashboard** continues to call the **Public status route**. The client did not need a coordinated release.
2. The **Public status route** now sends all status reads to the **Status service**. Keep the router only if it still provides behavior the entry point or service cannot take over.
3. The **Status service** reads from the **Status DB** and no longer needs the old status handler.
4. The **Monolith writer** still records valid order changes and their journal entries in the **Orders DB**.
5. The **Committed change feed** carries committed journal entries from the **Orders DB**. It stays live after the route cutover.
6. Applying those entries advances the **Status DB**. The writer and the public reader are now separate, but the reader still depends on timely delivery of changes.

Before deleting the old handler, check traffic from public and internal callers, verify that the new path held up during the load you care about, and explicitly close the rollback window. After deletion, moving traffic back is no longer a route edit; it would require restoring the old implementation. Remove its routing configuration and alerts that only existed for the overlap, but keep monitoring the feed and projection.

The win is specific: you can scale and change the status reader without releasing the payment or shipment code. You paid for that independence with another service, another database, and a pipeline whose freshness you must operate. Keep that trade only where it solves a real problem. The next slice can wait until you can name its contract, its write authority, and the old code you expect to delete.

**Key points**
- Route first, build and verify the replacement second, then move live traffic.
- Retire the old handler only after confirming nobody still needs it and closing the rollback window.
- Call the slice done when the old behavior is gone and the remaining dependencies are explicit.
