# REST vs GraphQL vs gRPC vs WebSockets

The inventory team starts with one endpoint: `GET /api/stock/SKU-42`. It returns the number of units available and the warehouse that holds them. The product page needs both fields, and when a SKU doesn't exist, the response is an HTTP `404`.

Then the mobile app builds a screen that needs only the available count. The team can ship the extra field and move on. But as more screens arrive, it has to decide whether to add an endpoint for each screen or let clients ask for the fields they need.

The order service has a different problem. It needs a callable operation that both Java teams can build against, and it won't wait indefinitely for an inventory response. The warehouse dashboard has a different problem again: it needs to watch a SKU, change what it watches, and receive new values without repeatedly asking.

The team keeps one inventory model. It chooses an interface for each interaction that actually needs one. None of the interfaces turns the available count into a promise that the stock will still be there at checkout.

**REST exposes resources through a uniform interface, GraphQL lets callers select fields from a typed schema, gRPC invokes typed service methods, and WebSockets keep a connection open so either side can send messages.**

## Start With the Interaction

Ask what the caller wants to do before you choose how to encode the bytes. Buying a product, drawing a screen, invoking a service, and watching a live value are different jobs. In this example, all four interfaces read the same kind of data: a *snapshot*, which is what inventory reports at the moment it reads a SKU, or stock-keeping unit.

```mermaid
flowchart LR
    A["Inventory snapshot"] --> B["Product page reads a resource"]
    A --> C["Mobile screen selects fields"]
    A --> D["Order service calls a method"]
    A --> E["Warehouse dashboard watches a SKU"]
```

1. **Inventory snapshot** is the available count and warehouse for a SKU at read time. Each branch exposes that same business fact.
2. **Product page reads a resource**: the page asks for a named thing at a stable URL and receives its representation or an HTTP status saying it wasn't found.
3. **Mobile screen selects fields**: the screen asks for the available count, leaving the warehouse out of the response.
4. **Order service calls a method**: the caller invokes a named operation with a typed request and handles a typed reply or a service error.
5. **Warehouse dashboard watches a SKU**: the dashboard sends a watch instruction once and receives subsequent snapshots over the open connection. It can send a new watch instruction without opening another connection.

A *resource* is a thing with an identity, such as `/api/stock/SKU-42`. A *representation* is the data you send about that thing, such as a JSON object. REST is an architectural style, not another name for JSON over HTTP. In a REST-style HTTP API, familiar methods and status codes carry meaning across resources, and each request supplies the information the server needs to handle it without remembering the previous request.

A GraphQL *schema* declares the available operations, fields, and types. The caller sends an operation with a *selection set*: the fields it wants back. This is useful when different callers need substantially different views of related data. If all callers want the same two fields, a new query language and schema are unlikely to pay for themselves.

A *remote procedure call*, or RPC, lets a caller name an operation on another process. gRPC commonly defines operations and message types in a Protocol Buffers file and generates client and server code from it. Calling a generated method feels like calling Java, but the network can still time out after the server has done the work.

WebSocket is a communication protocol, not a resource or schema model. It is *full duplex*: either side can send while the other side is sending. You still have to define what a message means, what the receiver may do with it, and what a client should do when the connection drops.

**Key points**
- Choose for the caller's interaction, not for the payload format.
- REST, GraphQL, and gRPC primarily shape the API contract; WebSocket keeps a two-way message path open.
- A snapshot tells you what inventory reported, not what a later write will find.

## Four Interfaces for One Stock Catalog

The Spring Boot application serves the REST, GraphQL, and WebSocket examples on port `8080`. A separate gRPC launcher on port `9090` uses the same Java catalog class but has its own in-memory instance. The HTTP demo's changes are visible to the dashboard, not to the separate RPC process. In a deployed system, both processes would read from the same authoritative inventory store.

```mermaid
flowchart LR
    R["REST controller"] --> H["HTTP catalog"]
    Q["GraphQL controller"] --> H
    W["WebSocket publisher"] --> H
    G["gRPC endpoint"] --> P["RPC catalog"]
```

1. **REST controller** reads from **HTTP catalog** and, in this local demo, can change a count so you can see it propagate.
2. **GraphQL controller** reads from **HTTP catalog**. The GraphQL execution engine selects which fields to send back.
3. **WebSocket publisher** reads from **HTTP catalog** on a timer and sends the current value to each watcher.
4. **gRPC endpoint** reads from **RPC catalog**. The code is shared, but the catalog objects and their state are not.

### Shared data and a REST resource

Use the Boot starters `spring-boot-starter-webmvc`, `spring-boot-starter-graphql`, and `spring-boot-starter-websocket`. Put the Boot application and Spring components in `com.example.inventory`. Set the following in `src/main/resources/application.yml` so the unauthenticated teaching endpoint is reachable only through the local machine's loopback address.

```yaml
server:
  address: "127.0.0.1"
  port: 8080
```

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InventoryApplication {
    public static void main(String[] arguments) {
        SpringApplication.run(InventoryApplication.class, arguments);
    }
}
```

The catalog uses an in-memory map shared by the HTTP request threads and the WebSocket publisher. Replacing an immutable record means a reader sees a whole old or new snapshot, not a record partway through a change.

```java
package com.example.inventory;

import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import org.springframework.stereotype.Service;

@Service
public class StockCatalog {
    public record Stock(String sku, int available, String warehouseId) {}

    private final ConcurrentMap<String, Stock> stocks =
            new ConcurrentHashMap<>(Map.of(
                    "SKU-42", new Stock("SKU-42", 8, "W-1"),
                    "SKU-99", new Stock("SKU-99", 3, "W-1"),
                    "SKU-17", new Stock("SKU-17", 0, "W-2")));

    public Optional<Stock> find(String sku) {
        return Optional.ofNullable(stocks.get(sku));
    }

    public List<Stock> list() {
        return List.copyOf(stocks.values());
    }

    public Optional<Stock> setAvailable(String sku, int available) {
        return Optional.ofNullable(stocks.computeIfPresent(sku,
                (key, previous) -> new Stock(key, available, previous.warehouseId())));
    }
}
```

`GET` reads the resource. The demo's `PUT` sets an absolute count, so sending the same value twice doesn't subtract stock twice. This is not a reservation API: it doesn't check an order, protect against a lost update from another writer, or persist the count.

```java
package com.example.inventory;

import com.example.inventory.StockCatalog.Stock;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class StockResource {
    public record AvailabilityChange(Integer available) {}

    private final StockCatalog catalog;

    public StockResource(StockCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping("/api/stock/{sku}")
    public ResponseEntity<Stock> stock(@PathVariable("sku") String sku) {
        return ResponseEntity.of(catalog.find(sku));
    }

    @PutMapping("/api/stock/{sku}/availability")
    public ResponseEntity<Stock> setAvailable(
            @PathVariable("sku") String sku, @RequestBody AvailabilityChange change) {
        Integer available = change.available();
        if (available == null || available < 0) {
            return ResponseEntity.badRequest().build();
        }
        return ResponseEntity.of(catalog.setAvailable(sku, available));
    }
}
```

### A GraphQL query with caller-selected fields

Put this schema in `src/main/resources/graphql/inventory.graphqls`. `Query` is the root for reads. A trailing `!` means the value cannot be null. The `stock` result has no `!`, so a missing SKU can return `null` without an execution error. An existing SKU with zero units still returns a stock object.

```graphql
type Query {
  stock(sku: ID!): Stock
  stocks: [Stock!]!
}

type Stock {
  sku: ID!
  available: Int!
  warehouseId: ID!
}
```

A *resolver* supplies the value for a field. These two resolver methods fetch stock records; they don't need to inspect the caller's field selection to shape the response.

```java
package com.example.inventory;

import java.util.List;

import com.example.inventory.StockCatalog.Stock;
import org.springframework.graphql.data.method.annotation.Argument;
import org.springframework.graphql.data.method.annotation.QueryMapping;
import org.springframework.stereotype.Controller;

@Controller
public class StockQueries {
    private final StockCatalog catalog;

    public StockQueries(StockCatalog catalog) {
        this.catalog = catalog;
    }

    @QueryMapping
    public Stock stock(@Argument("sku") String sku) {
        return catalog.find(sku).orElse(null);
    }

    @QueryMapping
    public List<Stock> stocks() {
        return catalog.list();
    }
}
```

### A gRPC method with a generated contract

Put the contract in `src/main/proto/inventory.proto`. A *unary* call sends one request and returns one response, as opposed to sending a series of messages. The integers after the field names are wire identifiers, not positions in the Java object. Keep those identifiers stable as you evolve the contract.

```proto
syntax = "proto3";

package inventory.v1;
option java_package = "com.example.inventory.rpc";
option java_multiple_files = true;

service Inventory {
  rpc GetStock (GetStockRequest) returns (GetStockReply);
}

message GetStockRequest {
  string sku = 1;
}

message GetStockReply {
  string sku = 1;
  int32 available = 2;
  string warehouse_id = 3;
}
```

Run `protoc` with Java output and the `protoc-gen-grpc-java` plugin, and add the generated sources to the build. Use matching grpc-java dependencies `grpc-netty-shaded`, `grpc-protobuf`, and `grpc-stub`. The generated message types and service base class come from the schema, not from Spring. This launcher uses plaintext on loopback for the demo.

```java
import java.io.IOException;
import java.net.InetSocketAddress;

import com.example.inventory.StockCatalog;
import com.example.inventory.rpc.GetStockReply;
import com.example.inventory.rpc.GetStockRequest;
import com.example.inventory.rpc.InventoryGrpc;
import io.grpc.Server;
import io.grpc.Status;
import io.grpc.netty.shaded.io.grpc.netty.NettyServerBuilder;
import io.grpc.stub.StreamObserver;

public final class InventoryRpcServer {
    public static void main(String[] arguments) throws IOException, InterruptedException {
        Server server = NettyServerBuilder
                .forAddress(new InetSocketAddress("127.0.0.1", 9090))
                .addService(new StockEndpoint(new StockCatalog()))
                .build()
                .start();
        Runtime.getRuntime().addShutdownHook(new Thread(server::shutdown));
        server.awaitTermination();
    }

    private static final class StockEndpoint extends InventoryGrpc.InventoryImplBase {
        private final StockCatalog catalog;

        private StockEndpoint(StockCatalog catalog) {
            this.catalog = catalog;
        }

        @Override
        public void getStock(GetStockRequest request, StreamObserver<GetStockReply> reply) {
            catalog.find(request.getSku()).ifPresentOrElse(stock -> {
                reply.onNext(GetStockReply.newBuilder()
                        .setSku(stock.sku())
                        .setAvailable(stock.available())
                        .setWarehouseId(stock.warehouseId())
                        .build());
                reply.onCompleted();
            }, () -> reply.onError(
                    Status.NOT_FOUND.withDescription("Unknown SKU").asRuntimeException()));
        }
    }
}
```

A gRPC *channel* manages connections to a target. A *stub* is the generated client object that exposes callable methods on that channel. A *deadline* limits how long the caller is willing to wait for a call to complete. The one-shot client closes the channel on exit; a service would reuse it across calls.

```java
import java.util.concurrent.TimeUnit;

import com.example.inventory.rpc.GetStockReply;
import com.example.inventory.rpc.GetStockRequest;
import com.example.inventory.rpc.InventoryGrpc;
import io.grpc.ManagedChannel;
import io.grpc.netty.shaded.io.grpc.netty.NettyChannelBuilder;

public final class InventoryRpcClient {
    public static void main(String[] arguments) {
        ManagedChannel channel = NettyChannelBuilder.forAddress("127.0.0.1", 9090)
                .usePlaintext()
                .build();
        try {
            var stub = InventoryGrpc.newBlockingStub(channel);
            var request = GetStockRequest.newBuilder().setSku("SKU-42").build();

            // Wrong for a request with a latency budget: stub.getStock(request);
            GetStockReply reply = stub.withDeadlineAfter(300, TimeUnit.MILLISECONDS)
                    .getStock(request);
            System.out.println(reply.getAvailable());
        } finally {
            channel.shutdownNow();
        }
    }
}
```

### A WebSocket that sends new snapshots

The application protocol is deliberately small: the client sends a text message containing a SKU, and the server sends JSON snapshots for that SKU. Sending another SKU replaces the watch. The demo samples current state, so it can miss intermediate changes and can repeat a snapshot when nothing has changed.

```java
package com.example.inventory;

import java.io.IOException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;
import tools.jackson.databind.json.JsonMapper;

@Component
public class StockFeedSocket extends TextWebSocketHandler {
    private record Watch(WebSocketSession session, String sku) {}

    private final StockCatalog catalog;
    private final JsonMapper json;
    private final ConcurrentMap<String, Watch> watches = new ConcurrentHashMap<>();

    public StockFeedSocket(StockCatalog catalog, JsonMapper json) {
        this.catalog = catalog;
        this.json = json;
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message)
            throws IOException {
        String sku = message.getPayload();
        if (catalog.find(sku).isEmpty()) {
            session.close(CloseStatus.POLICY_VIOLATION);
            return;
        }
        watches.put(session.getId(), new Watch(session, sku));
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        watches.remove(session.getId());
    }

    @Scheduled(fixedDelay = 1000)
    public void publishSnapshots() {
        watches.forEach((sessionId, watch) -> {
            WebSocketSession session = watch.session();
            try {
                var stock = catalog.find(watch.sku()).orElseThrow();
                session.sendMessage(new TextMessage(json.writeValueAsString(stock)));
            } catch (IOException | IllegalStateException failure) {
                watches.remove(sessionId);
                try {
                    session.close(CloseStatus.SERVER_ERROR);
                } catch (IOException ignored) {
                    // The failed session has already been removed from the watch list.
                }
            }
        });
    }
}
```

```java
package com.example.inventory;

import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;

@Configuration(proxyBeanMethods = false)
@EnableWebSocket
@EnableScheduling
public class StockFeedConfiguration implements WebSocketConfigurer {
    private final StockFeedSocket feed;

    public StockFeedConfiguration(StockFeedSocket feed) {
        this.feed = feed;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        registry.addHandler(feed, "/ws/stock");
    }
}
```

One scheduled task writes all the snapshots. Its next pass starts one second after the previous pass finishes, not one second after it starts. That keeps concurrent writes out of this demo, but it also means a slow write can delay every watcher. Do not use this publisher as-is for a large dashboard fleet.

**Key points**
- The catalog supplies business data; each adapter owns its wire contract.
- Define missing-data behavior explicitly: REST `404`, GraphQL `null` here, gRPC `NOT_FOUND`, and a WebSocket policy close for an unknown watch.
- The WebSocket demo sends replaceable snapshots, not a history of changes.

## Under the Hood

### REST: from a request mapping to response bytes

At startup, Spring MVC's `RequestMappingHandlerMapping` registers which controller methods match which paths and HTTP methods. That work is done once. At runtime, the embedded Tomcat server hands the request to Spring MVC's `DispatcherServlet` on a request thread. The servlet asks its handler mappings for a match. `RequestMappingHandlerAdapter` invokes the matched Java method after resolving the path variable.

The catalog read is an in-process map lookup. On return, `HttpEntityMethodProcessor` handles the `ResponseEntity`: it applies the status and headers and passes a present body to a suitable `HttpMessageConverter`. For this JSON response, the converter uses Jackson to turn the Java record into bytes. An empty `Optional` took the same route to the controller but produced a `404` with no stock object to serialize.

### GraphQL: from a document to a field tree

At startup, Spring GraphQL builds its executable schema from the schema files and registered wiring. `AnnotatedControllerConfigurer` connects a method such as `StockQueries.stock` to a GraphQL Java `DataFetcher` for the `stock` field on `Query`. A `DataFetcher` is the callable object the engine uses to obtain a field's value.

At runtime, the HTTP endpoint receives a document and any variable values from the JSON request. Spring GraphQL supplies those inputs to GraphQL Java, whose `graphql.GraphQL.executeAsync` starts execution. The engine obtains a parsed document, validates it against the schema, and executes the selected operation. For a valid call to `stock`, the engine invokes the root fetcher with the supplied SKU. It then resolves only the selected child fields, using `PropertyDataFetcher` to read record accessors where no field-specific fetcher is registered.

The selection set limits response fields, not necessarily database columns or database round trips. Our root method loads a whole record. It does a synchronous read, and selecting three fields does not create three worker threads. A resolver that calls a database blocks whichever thread runs that resolver unless the application deliberately arranges otherwise.

The execution result separates `data` from `errors`. An error resolving a nullable field can leave other data intact; an error at a non-null field can make a parent value null. Check the result, not just the HTTP status. A `200` response can carry execution errors, but that does not mean all GraphQL failures are returned as `200`.

### gRPC: from a generated stub to an HTTP/2 stream

The generated server implements `BindableService`. When the builder adds the service, its binding supplies a `ServerServiceDefinition` with a method descriptor and a handler for `GetStock`. A `MethodDescriptor` describes a method's name, call shape, and how to encode and decode its messages. This is how the server knows which Java handler to call without guessing from the shape of the request.

```mermaid
sequenceDiagram
    participant A as App
    participant B as Stub
    participant L as Channel
    participant H as HTTP/2 transport
    participant S as Server
    participant C as Catalog
    A->>B: Call getStock
    B->>L: Start unary call with method descriptor
    L->>H: Open stream
    H->>S: Deliver initial headers with method path
    S->>S: Match path to registered method
    H->>S: Deliver framed request and end request side
    S->>S: Decode request and invoke endpoint
    S->>C: Find SKU
    C-->>S: Return snapshot
    S-->>H: Write reply and final status
    H-->>L: Deliver reply and final status
    L-->>B: Complete call
    B-->>A: Return decoded reply
```

1. **App** invokes `getStock` on **Stub**. The generated blocking stub uses `ClientCalls.blockingUnaryCall`, so the calling thread waits for a reply or failure.
2. **Stub** starts the call through **Channel** with the generated method descriptor. The **HTTP/2 transport** opens a stream and sends initial headers with `:path` set to `/inventory.v1.Inventory/GetStock`. Multiple streams can share a connection.
3. **Server** uses that path to find the registered method. The request message follows the initial headers. Its gRPC framing is a one-byte compression flag, a four-byte length, and the payload; it can span multiple HTTP/2 DATA frames.
4. With the default execution model, Netty event-loop threads handle network I/O and gRPC dispatches application callbacks through a server executor. The server decodes the request using the selected method's marshaller and invokes the unary endpoint, which calls **Catalog**.
5. **Catalog** returns a snapshot to **Server**. This is a local call; neither gRPC nor HTTP/2 adds another network hop to the map lookup.
6. **Server** sends the encoded reply and final status through the **HTTP/2 transport**. In the normal response, the final `grpc-status` is carried in trailers, which are headers sent at the end of the response.
7. The transport delivers the reply and status to the call running through **Channel**. The call machinery uses the gRPC status, not HTTP `200` alone, to decide whether the operation succeeded.
8. **Stub** returns the decoded reply to **App**, unblocking the caller. On the missing-SKU path it throws `StatusRuntimeException` with `NOT_FOUND` instead.

### WebSocket: from an HTTP upgrade to independent messages

At startup, `WebSocketConfigurer` registers the handler at `/ws/stock`. In this demo's HTTP/1.1 handshake, a client requests an upgrade. Spring's `WebSocketHttpRequestHandler` delegates to a `HandshakeHandler`; the servlet container takes over the upgraded connection when the handshake succeeds. The server answers `101 Switching Protocols`. After that, the connection carries WebSocket frames, not more HTTP requests and responses.

The container delivers a complete text message to Spring, which invokes `handleTextMessage` on the handler. That callback updates the watch map. It doesn't hold an HTTP request open waiting for the next stock value. The scheduled publisher runs separately, reads the watch map, and sends text messages through the stored `WebSocketSession` objects. The map holds per-connection state until a watch is removed. A new connection after a failure doesn't recover that state.

### See It Yourself

Set breakpoints in `DispatcherServlet.doDispatch`, `StockQueries.stock`, and `StockFeedSocket.handleTextMessage`. An ordinary MVC request matches the stock resource method. A GraphQL request reaches the GraphQL HTTP endpoint before the execution engine calls your resolver. On the RPC side, set a breakpoint in `StockEndpoint.getStock` and compare its thread with the thread blocked in the client.

```bash
curl -i http://127.0.0.1:8080/api/stock/SKU-404

curl -sS http://127.0.0.1:8080/graphql \
  -H 'Content-Type: application/json' \
  --data '{"query":"{ stock(sku: \"SKU-404\") { available } }"}'
```

The REST request returns `404`; the GraphQL query returns a `data` object whose `stock` field is null. For a WebSocket, open the browser's network inspector on the same origin and watch the handshake and subsequent messages separately.

**Key points**
- REST dispatches to a controller by HTTP method and path; GraphQL dispatches field work against its schema.
- gRPC dispatches by method descriptor and reports operation status separately from HTTP status.
- WebSocket dispatches the handshake once, then delivers messages to callbacks over the open connection.

## What Breaks in Production

### A small reply can hide expensive work

Suppose the inventory schema later adds a nested `warehouse` object. If the resolver loads each warehouse separately for a list of stock items, three stock rows cause three warehouse queries, even though two rows refer to `W-1`. This is the *N+1 problem*: one query gets the list, then one more runs for each item.

```sql
-- Wrong: the child resolver performs a lookup for each stock row.
SELECT id, name FROM warehouse WHERE id = 'W-1';
SELECT id, name FROM warehouse WHERE id = 'W-1';
SELECT id, name FROM warehouse WHERE id = 'W-2';

-- Right: one batched lookup for the distinct keys from this request.
SELECT id, name FROM warehouse WHERE id IN ('W-1', 'W-2');
```

A request-scoped data loader collects keys for a batch, fetches them together, and supplies the results to the waiting resolvers. Keeping it scoped to the request avoids inadvertently sharing a caller's data with another caller. Also limit list sizes and query cost: a field that returns a large list can be expensive even when the query is shallow. For REST, the same caution applies to an endpoint returning an unbounded collection.

### Slow readers turn delivery into retained memory

If every generated snapshot goes onto a queue, a slow WebSocket client can make the queue grow faster than its writer drains it. If you avoid the queue by sending to all clients on one shared thread, as in the demo, a stalled send can instead delay everyone. *Backpressure* is how you make the producer slow down or otherwise limit the work it leaves for the consumer. For replaceable stock snapshots, you can discard old pending values rather than keep them all.

```mermaid
flowchart LR
    P["Stock producer"] --> S["Latest snapshot slot"]
    S -->|New value arrives| S
    S -->|Writer is ready| W["Session writer"]
    W -->|Local send completes| T["Browser receipt unconfirmed"]
    T -->|Browser receives message| C["Dashboard"]
    W -->|Write stalls past budget| X["Closed connection"]
```

1. **Stock producer** offers a snapshot to **Latest snapshot slot** without waiting for a network write.
2. On **New value arrives**, **Latest snapshot slot** replaces its pending value. The point is to deliver useful current state rather than accumulate stale data.
3. On **Writer is ready**, **Session writer** takes the pending value and makes the send. One writer owns the order of sends for that session.
4. **Local send completes** does not confirm browser receipt. The **Dashboard** gets the snapshot when its WebSocket receives the message. An earlier value may still be buffered or in flight while a newer one waits in the slot.
5. On **Write stalls past budget**, the session becomes a **Closed connection**. The server releases the watch rather than carrying indefinitely stalled work.

The buffer below is for one watched SKU with snapshots published in order. It does not start a writer or enforce a send deadline. Those are separate responsibilities. If you must deliver every transition, replacing pending values is incorrect; use a bounded delivery design with an explicit way to resume missed events.

```java
package com.example.inventory;

import java.util.Queue;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.atomic.AtomicReference;

import com.example.inventory.StockCatalog.Stock;

final class UnboundedStockOutbox {
    private final Queue<Stock> pending = new ConcurrentLinkedQueue<>();

    void publish(Stock snapshot) {
        pending.add(snapshot); // Wrong: a slow writer leaves every snapshot queued.
    }

    Stock poll() {
        return pending.poll();
    }
}

final class LatestStockOutbox {
    private final AtomicReference<Stock> pending = new AtomicReference<>();

    void publish(Stock snapshot) {
        pending.set(snapshot); // Right for snapshots that can replace earlier ones.
    }

    Stock poll() {
        return pending.getAndSet(null);
    }
}
```

### Budget for waiting, failure, and rollout

A gRPC deadline includes time the call spends waiting, not just time inside the service method. If the caller's deadline expires, cancellation can reach the server, but code already running may still finish. The same uncertainty applies to an HTTP write whose connection drops before the response arrives. Don't retry a stock deduction unless the server can recognize the retry as the same operation. And don't let each retry start a fresh budget when the upstream caller is already about to give up.

Long-lived connections are not evenly redistributed just because you add another replica. A WebSocket stays with the process that accepted it until it closes. A long-lived gRPC stream likewise stays on its selected connection. During deployment, stop admitting new work to a draining replica, give existing work a bounded time to finish, and make clients wait a randomized delay before reconnecting. Verify that intermediaries handle WebSocket upgrades or gRPC's HTTP/2 traffic and trailers before relying on them.

Authentication identifies the caller; authorization decides what that caller may access. A successful WebSocket handshake doesn't authorize every SKU the client might ask to watch. A valid GraphQL document doesn't authorize every warehouse it references. Enforce access against the business objects, not just against `/ws/stock` or `/graphql`. Protect production connections with TLS; the loopback demo deliberately leaves that setup out.

**Key points**
- Count resolver work and downstream calls, not only response bytes.
- Separate production of live updates from delivery to slow connections, and bound what can wait.
- Treat a timeout as an unknown outcome for a write; a retry is safe only when the operation's design makes it safe.

## What REST, GraphQL, gRPC, and WebSockets Are NOT

### Not four interchangeable replacements

GraphQL can serve a query over HTTP and deliver subscriptions over WebSockets using an agreed message protocol. gRPC supports streaming as well as unary calls. A browser that only needs server-to-client notifications can also use Server-Sent Events, an HTTP response that stays open and carries events. Don't choose a two-way protocol merely because you need the server to send updates.

### Not a speed ranking

A cacheable REST response served near the caller can avoid an origin call entirely. A GraphQL request can replace several client round trips and still do more database work. Protocol Buffers can reduce message size, but that doesn't help much if the call spends most of its time waiting for a lock. A WebSocket avoids repeated handshakes when messages are frequent, but keeping connections open for rarely changing data has a cost. Measure the interaction you will actually run: the work it triggers, how long it waits, and what it retains.

### Not a consistency guarantee

```mermaid
flowchart LR
    A["Dashboard shows eight units"] --> B["Checkout requests a reservation"]
    B --> C{"Enough stock when reserving?"}
    C -->|Yes| D["Reservation committed"]
    C -->|No| E["Reservation refused"]
```

1. **Dashboard shows eight units** because the last snapshot said eight were available. Other customers may have ordered since then.
2. **Checkout requests a reservation** because displaying the count did not claim any of those units.
3. **Enough stock when reserving?** is a decision the authoritative inventory service must make as part of the write. The check and the reservation must not leave a gap in which another write can claim the same units.
4. On **Yes**, **Reservation committed** means the units were actually claimed for the order.
5. On **No**, **Reservation refused** means the order must handle insufficient stock, regardless of the number still on the dashboard.

Faster delivery makes the displayed number less stale. It doesn't make a read and a later write one indivisible operation. That guarantee belongs to the service and its storage, not to the interface.

**Key points**
- API contracts and message transports can be combined.
- Compare end-to-end cost on your workload, not protocols in isolation.
- Handle stock correctness at the reservation write, regardless of how you delivered the read.

## Putting It All Together

Start with the smallest interface that answers a real caller need. The product page can stay on REST. Add GraphQL when field selection solves a recurring problem across screens, not to shave one field from one response. Use gRPC for the internal call when the generated contract and deadline justify the additional infrastructure. Add the dashboard connection only when watching and changing watches on the same connection are useful.

```mermaid
flowchart TD
    A["New inventory caller"] --> B{"Browser needs ongoing two-way messages?"}
    B -->|Yes| C["WebSocket watch"]
    B -->|No| D{"Callers need different field selections?"}
    D -->|Yes| E["GraphQL query"]
    D -->|No| F{"Internal caller benefits from generated RPC?"}
    F -->|Yes| G["gRPC method"]
    F -->|No| H["REST resource"]
```

1. **New inventory caller** starts the decision with an interaction you can describe and test.
2. **Browser needs ongoing two-way messages?** If yes, **WebSocket watch** lets the browser change its watch while updates arrive. If no, move on to the shape of the read.
3. **Callers need different field selections?** If yes, **GraphQL query** gives callers that choice under a shared schema. If no, decide whether the service contract merits generated RPC code.
4. **Internal caller benefits from generated RPC?** If yes, **gRPC method** gives the caller typed messages and a place to set a deadline. If no, **REST resource** gives it a stable URL and ordinary HTTP behavior.

To see the distinction on your machine, open `http://127.0.0.1:8080/api/stock/SKU-42` and run this in the browser console on that origin:

```javascript
const feed = new WebSocket("ws://127.0.0.1:8080/ws/stock");
feed.addEventListener("open", () => feed.send("SKU-42"));
feed.addEventListener("message", event => console.log(JSON.parse(event.data)));
```

Set the count from a terminal, then watch the existing connection. The next publisher pass sends the new snapshot without the browser issuing another request. A fresh REST read or GraphQL query in the Boot process sees the changed count too.

```bash
curl -i -X PUT http://127.0.0.1:8080/api/stock/SKU-42/availability \
  -H 'Content-Type: application/json' \
  --data '{"available":12}'

curl -sS http://127.0.0.1:8080/graphql \
  -H 'Content-Type: application/json' \
  --data '{"query":"{ stock(sku: \"SKU-42\") { available } }"}'
```

Before shipping, test what each caller does when the stock is missing, the downstream service is slow, or the connection disappears. Those tests pin down the parts of the contract that a successful response cannot show you.

**Key points**
- Start with one interface and add another only for a distinct interaction.
- Keep business rules shared, even when each interface represents failures differently.
- Test the slow and disconnected cases before treating an interface as ready.
