# Failure in Distributed Systems

At 12:05, an order service asks an inventory service to reserve two units of `MUG-42`. The inventory service saves the reservation, but its reply does not reach the order service. After 250 milliseconds, checkout gives up waiting and tells the customer the reservation failed.

The customer tries again. Inventory treats the second request as new and reserves two more units. The customer wanted two mugs; four units are now held. A timeout told checkout when to stop waiting, not whether inventory had changed anything.

During the lunch rush, the same slow link causes a second problem. More checkout requests arrive while earlier ones are still waiting. Eventually, requests that never call inventory are slow too: they share the same finite supply of server threads.

After the redesign, checkout gives each reservation a stable ID. If the reply is lost, checkout reports that the outcome is unknown and looks up that same ID rather than creating another reservation. It also limits how many callers can wait on inventory at once, leaving room for other work.

**A distributed failure is a loss of expected behavior across separately running components, where one component can fail or slow down without the others knowing what work it completed.**

## A Timeout Is Not a Verdict

In a local Java call, receiving a return value tells the caller that the invocation completed normally. Across a network, the work and the reply travel through different steps. Inventory can commit a reservation—make it durable in its database—before checkout receives the HTTP response. Losing that response does not reverse the commit.

This is a *partial failure*: part of the system stops behaving as expected while other parts keep running. Checkout can still answer requests while its path to inventory is broken. Inventory can still serve another caller while one connection to checkout is stalled. Asking whether “the system is up” misses the question that matters: which operation can which caller complete within the time it has?

For a reservation, checkout needs three business outcomes, not two. A **confirmation** says inventory recorded the reservation. An **explicit rejection** says inventory made a business decision not to reserve the units. An **unknown outcome** says checkout lacks evidence for either decision. A timeout is usually in the third category. So is a broken connection after the request may have reached the server.

```mermaid
flowchart TD
    Send["Checkout sends reservation"]
    Decide["Inventory handles request"]
    Confirm["Checkout receives confirmation"]
    Reject["Checkout receives rejection"]
    Unknown["Checkout has no verdict"]
    Send -->|Request arrives| Decide
    Send -->|Request never arrives| Unknown
    Decide -->|Commit and confirmation reaches checkout in time| Confirm
    Decide -->|Reject and rejection reaches checkout in time| Reject
    Decide -->|No usable decision reaches checkout in time| Unknown
```

1. **Checkout sends reservation** with a reservation ID. At this point, checkout has an intention, not evidence of a stock change.
2. If the request arrives, **Inventory handles request**. Inventory can apply its stock rules independently of what checkout observes.
3. If the request never arrives, **Checkout has no verdict**. Checkout cannot infer non-delivery from that observation alone.
4. If inventory commits and checkout gets the confirmation before it stops waiting, **Checkout receives confirmation** and has evidence to advance the order.
5. If inventory declines and checkout gets the rejection before it stops waiting, **Checkout receives rejection** and can report the stock decision.
6. If no usable decision reaches checkout before it stops waiting, **Checkout has no verdict**, even if inventory made a decision or tried to reply.

The distinction also applies to status codes. A `409 Conflict` can mean “not enough stock” if that is what the two services agreed it means for this endpoint. A `503 Service Unavailable` does not, by itself, prove that no reservation was made. A proxy can generate an error after the inventory application has already acted. Use the API contract—the agreed meaning of requests and responses—not a guess based on the first digit of the status code.

Slowness belongs in the same discussion. If checkout can wait only 250 milliseconds, a valid reply at 900 milliseconds is operationally a failure for that checkout request. It may still be a success in inventory’s database. You need both facts to explain the incident.

**Key points**
- The stock decision and checkout’s knowledge of it are separate facts.
- Model confirmation, explicit rejection, and unknown as distinct outcomes.
- Interpret HTTP statuses according to the endpoint contract, not as proof of database state.

## Make Uncertainty Part of the Code

The inventory contract in this example uses `PUT /reservations/{id}`. Checkout chooses the ID before sending the request. Inventory returns `201 Created` for a new reservation, `200 OK` when the same request already has a reservation, and `409 Conflict` for insufficient stock. A request that reuses the ID with different input gets `422 Unprocessable Content`, not a stock rejection. Inventory retains both confirmations and stock rejections for the agreed decision-retention window. A later `GET` on the same URI reports the stored decision, or returns `404 Not Found` if no decision is visible. During that window, an identical replay of a rejected request returns the original `409`, even if stock has changed.

This contract is *idempotent*: repeating the same operation with the same ID has the same intended effect as doing it once. The HTTP verb does not implement that promise. Inventory must enforce the ID and compare the input. In production, saving the decision and changing stock need to happen in the same database transaction, a unit of work that commits or rolls back together. Otherwise inventory could change stock, crash before recording the ID, and apply the same change again after restart.

```mermaid
flowchart TD
    Id["Persist reservation ID"]
    Call["Send one PUT"]
    Result["Classify response"]
    Finish["Record known outcome"]
    Pending["Keep order pending"]
    Read["Read same reservation ID"]
    Id --> Call
    Call --> Result
    Result -->|Confirmed or rejected| Finish
    Result -->|No definitive answer| Pending
    Pending -->|Reconcile later| Read
    Read -->|Decision is visible| Finish
    Read -->|Still no decision| Pending
```

1. **Persist reservation ID** means saving the ID with the pending order before the first network call. A restarted checkout process can then recover the same ID.
2. **Send one PUT** uses that ID and the intended SKU and quantity. This path does not retry inline.
3. **Classify response** means comparing what arrived with the statuses in the inventory contract, or recording that no usable answer arrived.
4. **Record known outcome** advances the order on confirmation or closes the reservation attempt on an explicit rejection.
5. **Keep order pending** preserves the unresolved operation instead of treating a transport exception as a stock decision.
6. **Read same reservation ID** is reconciliation: a later process checks the existing operation to resolve what checkout could not determine.
7. If the decision is visible, **Record known outcome** saves it on the order. If it is not visible yet, **Keep order pending** retains the ID and avoids creating a second reservation.

Here is the tempting version. It returns the same `false` for insufficient stock, a broken socket, and unexpected non-`2xx` responses. It also returns `true` for any `2xx`, even one the contract does not define as confirmation. A caller cannot recover the difference once the method has discarded it. Calling this method a second time also generates a new ID.

```java
package com.example.resilience;

import java.util.Map;
import java.util.UUID;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

public final class BooleanInventoryClient {
    private final RestClient client;

    public BooleanInventoryClient(RestClient client) {
        this.client = client;
    }

    public boolean reserve(String sku, int quantity) {
        try {
            return client.put()
                    .uri("/reservations/{id}", UUID.randomUUID())
                    .body(Map.of("sku", sku, "quantity", quantity))
                    .retrieve()
                    .toBodilessEntity()
                    .getStatusCode()
                    .is2xxSuccessful();
        } catch (RestClientException exception) {
            return false; // Loses the distinction between rejection and uncertainty.
        }
    }
}
```

The corrected client receives the durable ID from its caller. It returns a business outcome separately from the evidence used to classify it. `PROTOCOL_ERROR` still has an unknown business outcome, but it should prompt investigation rather than indefinite automatic retries. A `422`, for example, indicates a caller defect under this contract. An operator can use the stored ID to find out what the original operation did.

```java
package com.example.resilience;

import java.util.Objects;
import java.util.UUID;
import org.springframework.http.MediaType;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

public final class InventoryClient {
    private final RestClient client;

    public InventoryClient(RestClient client) {
        this.client = Objects.requireNonNull(client);
    }

    public ReservationResult reserve(UUID reservationId, String sku, int quantity) {
        try {
            return client.put()
                    .uri("/reservations/{id}", reservationId)
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(new ReservationRequest(sku, quantity))
                    .exchange((request, response) -> classify(response.getStatusCode().value()));
        } catch (ResourceAccessException exception) {
            return new ReservationResult(Outcome.UNKNOWN, Evidence.IO_FAILURE, 0);
        } catch (RestClientException exception) {
            return new ReservationResult(Outcome.UNKNOWN, Evidence.CLIENT_ERROR, 0);
        }
    }

    private static ReservationResult classify(int status) {
        return switch (status) {
            case 200, 201 -> new ReservationResult(
                    Outcome.CONFIRMED, Evidence.INVENTORY_DECISION, status);
            case 409 -> new ReservationResult(
                    Outcome.REJECTED, Evidence.INVENTORY_DECISION, status);
            case 429, 502, 503, 504 -> new ReservationResult(
                    Outcome.UNKNOWN, Evidence.TEMPORARY_HTTP_FAILURE, status);
            default -> new ReservationResult(
                    Outcome.UNKNOWN, Evidence.PROTOCOL_ERROR, status);
        };
    }

    public enum Outcome { CONFIRMED, REJECTED, UNKNOWN }

    public enum Evidence {
        INVENTORY_DECISION, IO_FAILURE, CLIENT_ERROR, TEMPORARY_HTTP_FAILURE, PROTOCOL_ERROR
    }

    public record ReservationResult(Outcome outcome, Evidence evidence, int httpStatus) {}

    public record ReservationRequest(String sku, int quantity) {}
}
```

`RestClient` is Spring’s synchronous HTTP client: the calling thread waits for the exchange. Its `exchange` method gives your callback the response rather than applying the default status handling used by `retrieve()`. The example needs only the response status. The callback reads it without reading or returning the body stream. In `ReservationResult`, `0` is a local sentinel meaning no HTTP status was retained, not an HTTP status.

Configure a dedicated client rather than quietly inheriting transport defaults. This application uses `spring-boot-starter-restclient` and constructs the JDK HTTP transport explicitly. A connect timeout bounds establishment of a new connection; it does not apply to a connection that can be reused. The application’s `request-timeout` value is passed to Spring’s `JdkClientHttpRequestFactory.setReadTimeout`, not to `HttpRequest.Builder.timeout`. Spring can cancel an exchange still waiting for a response or close its body stream if the response has already arrived. That timer is not an end-to-end checkout deadline.

```yaml
inventory:
  base-url: http://localhost:8081
  connect-timeout: 100ms
  request-timeout: 250ms
```

```java
package com.example.resilience;

import java.net.http.HttpClient;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class InventoryHttpConfiguration {
    @Bean
    InventoryClient inventoryClient(
            @Value("${inventory.base-url}") String baseUrl,
            @Value("${inventory.connect-timeout}") Duration connectTimeout,
            @Value("${inventory.request-timeout}") Duration requestTimeout) {
        HttpClient transport = HttpClient.newBuilder()
                .connectTimeout(connectTimeout)
                .build();
        JdkClientHttpRequestFactory factory = new JdkClientHttpRequestFactory(transport);
        factory.setReadTimeout(requestTimeout);
        RestClient client = RestClient.builder()
                .baseUrl(baseUrl)
                .requestFactory(factory)
                .build();
        return new InventoryClient(client);
    }
}
```

The application code shown here makes one `exchange` call. That does not prove exactly one delivery to inventory: infrastructure can replay a request, and later reconciliation may deliberately resend it. The stable ID is what lets inventory recognize both cases.

**Key points**
- Persist the operation ID before making the network call.
- Return business outcomes separately from transport or protocol evidence.
- Enforce idempotency where the stock change is made; a `PUT` alone does not enforce it.

## Under the Hood

At startup, Spring creates the `InventoryClient` bean by calling `InventoryHttpConfiguration.inventoryClient`. The configuration constructs one JDK `HttpClient`, wraps it in a `JdkClientHttpRequestFactory`, and sets that factory on a `RestClient`. This creates objects and configuration, not an inventory reservation or a network probe. An application can start successfully even if nothing is listening on `localhost:8081`.

Reusing the client matters because the JDK transport can maintain reusable connections across calls. Creating a transport for every reservation would give up that reuse and increase connection setup work. The reservation data, in contrast, belongs to one call: the URI, headers, and request body are assembled when checkout calls `reserve`.

```mermaid
sequenceDiagram
    participant C as Checkout
    participant R as Spring
    participant J as JDK
    participant I as Inventory
    participant D as Database
    C->>R: Configure PUT and invoke exchange
    R->>R: Create request and configure JSON body writer
    R->>J: Start HTTP exchange
    J->>I: Deliver request bytes
    I->>D: Write stock change and decision in one transaction
    I->>D: Commit transaction
    D-->>I: Commit succeeds
    I--xJ: Attempted reply is lost
    Note over R,J: Spring read timeout expires before headers arrive
    R->>J: Cancel pending response future
    R-->>C: Throw ResourceAccessException
    Note over C: InventoryClient returns UNKNOWN with IO_FAILURE
```

1. **Checkout** calls `InventoryClient.reserve` on its request thread. The client calls `RestClient.put()`, expands the reservation ID into the URI, sets the JSON content type, and supplies the request record before invoking `exchange` on **Spring**.
2. **Spring** asks `JdkClientHttpRequestFactory` to create the request backed by the **JDK** client, with the configured read timeout. Spring then configures headers and the JSON body writer on that request. The converter writes the record as JSON when the transport consumes the request body.
3. The **JDK** client sends the request to **Inventory**, reusing a suitable connection if one is available. JDK transport work is not the same thing as the checkout request thread: the transport can perform network work separately while the synchronous checkout call still waits for a result.
4. **Inventory** handles the request on its own server execution path. It asks the **Database** to save the stock change and the decision together. A uniqueness constraint on the reservation ID prevents two concurrent arrivals from each registering a distinct reservation for that ID; inventory’s transaction logic must also keep stock from being decremented twice.
5. The **Database** commits and tells **Inventory** the transaction succeeded. The reservation can now survive a restart. Nothing about that commit requires **Checkout** to be alive or connected.
6. **Inventory** attempts to reply, but in this example the reply does not reach the **JDK** client. Inventory may record a successful request even though checkout never sees a success status.
7. **Spring**’s JDK request adapter reaches its configured read timeout while waiting for the response. It cancels the pending **JDK** response future and reports the cancellation as an `HttpTimeoutException`, an I/O failure. A connection reset could end the wait sooner; the outcome would still be unknown on this path.
8. **Spring** exposes the I/O failure as a `ResourceAccessException` to **Checkout**. `InventoryClient` catches it and returns `UNKNOWN` with `IO_FAILURE`. No status callback classifies the reservation because there was no usable response status.

On the successful path, the transport makes the response available and Spring invokes the `exchange` callback with it. The callback reads the status and returns a `ReservationResult`. Spring closes the response when the exchange finishes. This is why a callback should extract the data it needs rather than handing a live response stream to code that runs after the exchange.

Notice what is absent from the failure path: there is no call back to the database to undo the reservation. In this setup, Spring’s JDK request adapter enforces the read timeout on the caller side. It ends the caller’s wait, not the transaction running in another process. Inventory might already have committed, might be about to commit, or might never have received the request. Even promptly closing the caller’s connection is not a rollback protocol.

The reservation ID is how the two processes connect those facts later. Checkout stores an ID and the intended input. Inventory stores a decision indexed by that ID. A reconciliation read has to use a source suitable for answering the question: a read from a lagging database replica can miss a recent commit. Even a read from the primary can happen while the original write is still in progress. A single `404 Not Found` is therefore not a sound basis for creating a new reservation ID.

### See It Yourself

Use a local inventory test service and pause **after** the reservation transaction commits but **before** inventory sends response headers. If a call through the Spring proxy starts and commits the transaction, pause its caller after the proxied call returns. If the service joins an outer transaction, pause after that outer transaction commits instead. Send a checkout request against the 250-millisecond configuration and let checkout continue running while inventory is paused. A breakpoint in `InventoryClient.reserve` on the `ResourceAccessException` catch path lets you inspect what checkout actually got.

Resume inventory, then query the reservation URI with the original ID. For a local service implementing the example contract, the command is:

```bash
curl -i 'http://localhost:8081/reservations/8b6e6ee6-30c0-4a32-9a77-42e36f3c482e'
```

Use the ID you actually sent. A confirmed reservation after a checkout timeout is the evidence you are looking for. For a second run, pause inventory before it makes the stock decision. Checkout can observe the same timeout in both runs, even though the database was in a different state when the wait ended.

**Key points**
- Startup builds the client and transport; the first reservation call performs the exchange.
- The caller’s waiting thread, inventory’s execution, and the database transaction have separate lifetimes.
- A timeout explains why checkout stopped waiting, not what inventory committed.

## Keep One Slow Dependency from Taking the Service Down

A *deadline* is the latest time a caller can still use a result. Suppose the customer-facing request has 600 milliseconds left when checkout starts. If checkout uses 150 milliseconds for its own work and reserves 100 milliseconds to save and write the result, it has at most 350 milliseconds for inventory, including any waiting to start. Giving each attempt a fresh 350 milliseconds would destroy that budget. The numbers here are a design example, not recommended defaults.

A *cascade* happens when one failure consumes shared resources and causes otherwise healthy work to fail. At 200 inventory calls per second, an average wait of 20 milliseconds implies about four calls in flight on average. If the average wait rises to 250 milliseconds and the arrival rate holds, about 50 calls are in flight. Those are steady-state illustrations, not measurements. If checkout has only 40 threads available for this path, the second case cannot sustain the stated rate without queuing or shedding work.

```mermaid
flowchart TD
    Traffic["Checkout traffic"]
    Gate["Inventory concurrency limit"]
    Call["Bounded inventory call"]
    Yield["No inventory call"]
    Known["Record known decision"]
    Pending["Keep reservation pending"]
    Other["Handle without inventory"]
    Unavailable["Return temporary unavailability"]
    Traffic -->|Needs inventory| Gate
    Traffic -->|Does not need inventory| Other
    Gate -->|Permit available| Call
    Gate -->|No permit| Yield
    Call -->|Permit released and decision received| Known
    Call -->|Permit released and no definitive decision| Pending
    Yield -->|Persisted request can wait| Pending
    Yield -->|Request cannot be deferred| Unavailable
```

1. **Checkout traffic** includes requests that need inventory and requests that do not. Only the first group goes through this limit.
2. **Inventory concurrency limit** admits at most a fixed number of simultaneous inventory calls per checkout instance. The limit protects local capacity even when inventory gets slow.
3. With a permit, **Bounded inventory call** starts the exchange with a transport timeout. Admission does not promise that the exchange will succeed.
4. Without a permit, **No inventory call** rejects local admission immediately. The application knows this attempt sent nothing, which is stronger evidence than it has after a timeout.
5. If the call returns a definitive decision, the wrapper releases the permit before checkout proceeds to **Record known decision**.
6. If the call ends without a definitive decision, including when no response arrives, the wrapper releases the permit before checkout proceeds to **Keep reservation pending**. Remote work may still be running.
7. **No inventory call** can also lead to **Keep reservation pending** when checkout has already saved the request and can process it later. If the product does not support pending reservations, return temporary unavailability instead of promising future work.

A *bulkhead* is a limit that keeps one kind of work from consuming all of a shared resource. The small example below uses a `Semaphore`, a JDK object that counts available permits. It does not wait for a permit. An empty `Optional` means no attempt started; a present result can still mean an attempt started but its outcome is unknown. Keep the wrapper shared per dependency. Constructing it per request would give every request its own unused set of permits.

```java
package com.example.resilience;

import java.util.Objects;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.Semaphore;

public final class LimitedInventoryClient {
    private final InventoryClient client;
    private final Semaphore permits;

    public LimitedInventoryClient(InventoryClient client, int maxInFlight) {
        if (maxInFlight < 1) {
            throw new IllegalArgumentException("maxInFlight must be positive");
        }
        this.client = Objects.requireNonNull(client);
        this.permits = new Semaphore(maxInFlight);
    }

    public Optional<InventoryClient.ReservationResult> tryReserve(
            UUID reservationId, String sku, int quantity) {
        if (!permits.tryAcquire()) {
            return Optional.empty(); // Admission failed before any network call.
        }
        try {
            return Optional.of(client.reserve(reservationId, sku, quantity));
        } finally {
            permits.release();
        }
    }
}
```

This limit is local, not a fleet-wide quota. If eight checkout instances each permit 16 in-flight calls, they can have up to 128 admitted calls between them. Nor does the limit cap the number of remote operations still running after local callers timed out. Keep the limit tied to a constraint you can observe: checkout capacity, inventory’s useful throughput, or the connections the two sides can sustain.

A *retry* is an additional attempt after the original attempt. Adding retries while inventory is already saturated can keep it saturated. If a gateway makes up to three attempts at checkout, and checkout makes up to three attempts at inventory for each gateway attempt, one incoming request can produce up to nine inventory attempts. Assign retry ownership to one layer. Only consider a replay if the operation is safe to repeat with the same ID and there is time left for it. There is no useful retry for an explicit stock rejection.

Measure the two paths separately. Record time from admission to result, the number of admitted calls in progress, local admission rejections, and outcomes by bounded categories such as `IO_FAILURE`. Keep the reservation ID in logs or traces so you can join events across services; do not use a unique reservation ID as a metric dimension. Also track how long orders stay pending. A fast checkout response is not a recovery if pending reservations are piling up unnoticed.

**Key points**
- A deadline covers the whole operation, including waiting; a transport timeout covers only part of it.
- Limit concurrent downstream calls before they occupy all the capacity in the caller.
- Count local rejections and unknown remote outcomes separately.
- Assign retry ownership to one layer so attempts do not multiply.

## What Distributed Failure Is NOT

```mermaid
flowchart TD
    Missing["No confirmation received"]
    Truth["Find the reservation decision"]
    Undo["Choose a business action"]
    Protect["Protect checkout capacity"]
    Missing -->|Question about state| Truth
    Missing -->|Question about reversal| Undo
    Missing -->|Question about load| Protect
```

1. **No confirmation received** is an observation, not a complete description of the incident.
2. **Find the reservation decision** answers a question about state. Check inventory using the original ID rather than inferring the decision from the timeout.
3. **Choose a business action** answers a question about reversal. If a confirmed hold is no longer wanted, release it as a separate operation with its own outcome.
4. **Protect checkout capacity** answers a question about load. Limit waits and new calls so an incident does not spread to unrelated checkout work.

### Not Every Exception Is a Business Rejection

“Not enough stock” is a valid business result and can occur while every service is healthy. A response timeout is a failure to obtain a decision. Mapping both to “sold out” can send the customer away even though stock is being held for that order. It can also make an outage look like an abrupt change in buying behavior. Make the distinction visible in both the customer-facing order state and the operator’s measurements.

### Not a Transaction Rollback

A local transaction in checkout can roll back checkout’s database changes. It cannot reverse a committed reservation in inventory. If the customer abandons a pending order, inventory may still end up holding the mugs. A release operation is a *compensation*: a new business action that offsets a prior one. It can fail too, so it needs an identifier and a way to determine its outcome. If inventory supports expiring holds, expiration needs an explicit rule that cannot release stock already claimed by a confirmed order.

### Not Fixed by a Faster Error Alone

A shorter timeout and a concurrency limit reduce the resources occupied by a slow call. Neither tells you whether the reservation succeeded. A *circuit breaker*, which temporarily declines calls after observing failures, can protect the next request without explaining what happened to a previous one. Likewise, a *fallback*, or alternate behavior when the normal path fails, can keep a product page usable while inventory is unreachable. It cannot honestly promise a reservation that inventory has not confirmed.

**Key points**
- Business rejection, reversal, and capacity protection solve different problems.
- A rollback is local to the transaction that owns the write.
- Failing faster protects resources but does not resolve uncertain state.

## Putting It All Together

Start with the customer promise: an order is confirmed only when checkout has evidence that inventory reserved its stock. Save the pending order and reservation ID in a short local transaction before calling inventory. Do not keep that transaction open during the network wait; doing so can hold a database connection and locks while a different system decides how long checkout must wait.

Call inventory once within the time available. On confirmation, save the confirmed order. On the contract’s explicit stock rejection, save the declined order. If admission is refused or the call yields no verdict, keep the original ID and report the request as pending only if the product supports a later decision. A background process can then inspect pending orders and reconcile them without occupying customer request threads.

```mermaid
stateDiagram-v2
    state "Pending order" as Pending
    state "Confirmed order" as Confirmed
    state "Declined order" as Declined
    [*] --> Pending: save order and ID
    Pending --> Confirmed: reservation verified
    Pending --> Declined: stock rejection verified
    Pending --> Pending: outcome still unknown
```

1. The initial marker leads to **Pending order** after checkout saves the order and its reservation ID. This checkpoint makes recovery possible if checkout stops before or after the exchange.
2. **Pending order** becomes **Confirmed order** once either the original reply or a reconciliation read verifies the reservation.
3. **Pending order** becomes **Declined order** when checkout verifies the stock rejection. A missing response does not take this transition.
4. The transition from **Pending order** back to **Pending order** preserves the same ID when the outcome is still unknown. Schedule a later check within the product’s agreed time window; do not spin on the read or issue a fresh ID.

There is still a crash window between receiving a confirmation and saving it on the order. That is why reconciliation reads durable inventory state rather than relying on information that the original checkout thread held in memory. If inventory can no longer answer because it has discarded the decision, checkout needs an explicit investigation or expiration policy. Agree on how long decisions are retained before promising a reconciliation window to customers.

Before shipping, exercise the failure that matters: inventory commits, checkout does not receive the reply, and checkout restarts while the order is pending. Verify that the next worker finds the same reservation ID and records confirmation without reducing stock a second time. Then slow inventory while sending unrelated checkout traffic. Verify that admission is bounded and that unrelated work keeps moving. These checks answer two different questions: whether the business state stays correct and whether the service keeps useful capacity under load.

**Key points**
- Save pending state before the call and recover with the same reservation ID.
- Move an order to confirmed or declined only when you have evidence for that decision.
- Test both lost replies after commit and slow dependencies under load.
