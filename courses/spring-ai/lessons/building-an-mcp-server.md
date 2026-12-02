# Building an MCP Server

At 9:10 a.m., a warehouse operator asks an assistant whether order `ORD-1042` has shipped. The assistant can explain the shipping process, but it cannot read the order system. The operator opens a second application, looks up the order, and pastes the result back into the conversation.

The first integration fixes that for one assistant. Its developers write a custom HTTP adapter and hand-write a description of the order endpoint. When a second assistant needs the same lookup, another team writes another adapter. Both teams now have to keep their descriptions in sync with the order service.

The order team instead publishes `shipment_status` through Model Context Protocol, or MCP. A client can discover the operation, read the input schema that describes its arguments, and call it without a warehouse-specific adapter. The order service still decides what `ORD-1042` means and which facts to return.

At 9:12 a.m., the assistant answers from a shipment record rather than a guess. At noon, when more operators start using it, the team can tell whether slow calls are waiting for the order store or failing before they reach it. The protocol standardizes the exchange; it does not operate the service for you.

**An MCP server is a program that advertises capabilities and handles standardized requests from MCP clients to use them.**

## Design the Tool Contract

A **tool** is a named operation an MCP client can request. Its **contract** is the behavior clients can rely on: its name, description, accepted arguments, and the meaning of its results. For this service, start with one operation: look up the shipping status of an order by its public order ID.

The warehouse application owns the data and the rules. The MCP server exposes one way to reach those rules. Keep the shipping lookup independent of MCP so that a warehouse UI and an MCP client can use the same application logic without knowing about each other.

```mermaid
flowchart LR
    Host["Assistant host"] --> Client["MCP client"]
    Client --> Server["MCP server"]
    Server --> Service["Shipment service"]
    Service --> Store["Order store"]
```

1. The **Assistant host** runs the user-facing application and decides whether to use an external capability.
2. The **MCP client** manages the protocol exchange on behalf of the host. It asks the **MCP server** what it offers and sends a named call when the host chooses a tool.
3. The **MCP server** exposes the tool contract and dispatches the call to the **Shipment service**. It does not decide how to answer the operator.
4. The **Shipment service** applies the lookup rules and queries the **Order store**. The status travels back along the same path so the host can present it to the operator.

Design for three distinct outcomes. `ORD-1042` is a valid ID with a known shipment. `ORD-9999` is a valid ID with no matching record in this example. `1042` is invalid input. A storage timeout is none of those: it means the service could not determine the answer. Treating a timeout as “not found” would send an operator looking for a perfectly good order.

Return facts the caller can use independently of their wording. For an existing order, a status and a carrier are more useful than a paragraph that the assistant has to parse. Use plain values such as `IN_TRANSIT`, and specify whether a missing carrier means “not assigned” or “not exposed.” A small result is also easier to review for accidental disclosure.

Treat the public tool name and argument names as compatibility commitments. Renaming `orderId` to `id` changes the request even if the lookup behaves exactly as before. Prefer compatible additions where practical. If old and new clients need incompatible meanings, give the new operation a distinct name and retire the old one deliberately.

Not every order endpoint needs a tool. A fixed batch job that already knows which endpoint to call gets little from runtime discovery. MCP pays off when several hosts need to discover and invoke a curated set of operations. It costs another public contract to document, test, and operate.

**Key points**
- Expose a stable business operation, not a copy of your database interface.
- Distinguish invalid arguments, a missing record, and a failed lookup.
- Keep argument names and result meanings stable across deployments.

## Build the Server

Use Spring Boot's servlet web stack and Spring AI's MCP server starter. A **transport** is how protocol messages travel between processes. This example uses **Streamable HTTP**, which exposes an HTTP endpoint for MCP messages. It is a good fit when hosts connect to a service deployed separately from the host itself.

Place this `pom.xml` at the project root. The **BOM**, or bill of materials, supplies compatible Spring AI dependency versions; it does not add dependencies on its own. There is no model starter here. This server answers a shipment question by reading data, not by calling a language model.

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
    <artifactId>warehouse-mcp</artifactId>
    <version>1.0.0</version>
    <properties>
        <java.version>25</java.version>
        <spring-ai.version>2.1.0</spring-ai.version>
    </properties>
    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.ai</groupId>
                <artifactId>spring-ai-bom</artifactId>
                <version>${spring-ai.version}</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
        </dependencies>
    </dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-starter-mcp-server-webmvc</artifactId>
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

Put the server configuration in `src/main/resources/application.yml`. `SYNC` selects the synchronous server API: the tool method returns a plain result rather than a reactive type, and its caller gets that result only when the method returns. It does not mean all calls run one at a time. The loopback binding makes this an example you can run locally without exposing an unauthenticated tool to other machines.

```yaml
server:
  address: "127.0.0.1"
  port: 8080

spring:
  ai:
    mcp:
      server:
        name: "warehouse-shipping"
        version: "1.0.0"
        type: "SYNC"
        protocol: "STREAMABLE"
```

Save each public type in its own file under `src/main/java/com/example/shipping`. The main class has no MCP-specific startup code. The starter supplies server components through Boot's **auto-configuration**, which registers components based on the libraries and properties present in the application.

```java
package com.example.shipping;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class WarehouseMcpApplication {

    public static void main(String[] args) {
        SpringApplication.run(WarehouseMcpApplication.class, args);
    }
}
```

The sample store is an immutable map. Both known and missing orders return a `ShipmentStatus` record so the caller can distinguish the two with the same set of fields. In a real service, replace the map lookup with a call to the order system; keep the storage model out of the public result.

```java
package com.example.shipping;

import java.util.Map;

import org.springframework.stereotype.Service;

@Service
public class ShipmentService {

    private final Map<String, ShipmentStatus> shipments = Map.of(
            "ORD-1042", new ShipmentStatus("ORD-1042", "IN_TRANSIT", "DHL"),
            "ORD-1043", new ShipmentStatus("ORD-1043", "LABEL_CREATED", "UPS"));

    public ShipmentStatus lookup(String orderId) {
        return shipments.getOrDefault(
                orderId, new ShipmentStatus(orderId, "NOT_FOUND", null));
    }

    public record ShipmentStatus(String orderId, String status, String carrier) {
    }
}
```

Mark the adapter method with Spring AI's `@Tool` annotation. `@ToolParam` describes the accepted argument for clients. Validate it in Java as well: the schema tells the client to send a string, and the description tells it what the string should look like, but neither replaces the server's format check. This example accepts exactly four digits after `ORD-`; change that rule only if the actual order system uses a different format.

```java
package com.example.shipping;

import java.util.regex.Pattern;

import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;
import org.springframework.stereotype.Component;

@Component
public class ShipmentTools {

    private static final Pattern ORDER_ID = Pattern.compile("ORD-[0-9]{4}");

    private final ShipmentService shipmentService;

    public ShipmentTools(ShipmentService shipmentService) {
        this.shipmentService = shipmentService;
    }

    @Tool(name = "shipment_status",
            description = "Look up a warehouse order's shipment status by its public order ID.")
    public ShipmentService.ShipmentStatus shipmentStatus(
            @ToolParam(description = "Public order ID, for example ORD-1042.") String orderId) {
        if (orderId == null || !ORDER_ID.matcher(orderId).matches()) {
            throw new IllegalArgumentException("orderId must match ORD- followed by four digits");
        }
        return shipmentService.lookup(orderId);
    }
}
```

Explicitly export the adapter with a `ToolCallbackProvider`. A **tool callback** pairs a discoverable definition with a way to invoke its Java implementation. `MethodToolCallbackProvider` builds those callbacks from the annotated methods of the objects you pass it. The starter uses the provider to register tools on the MCP server. Merely making an object a Spring bean does not make every method on it a remote operation.

```java
package com.example.shipping;

import org.springframework.ai.tool.ToolCallbackProvider;
import org.springframework.ai.tool.method.MethodToolCallbackProvider;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class ShipmentToolConfiguration {

    @Bean
    ToolCallbackProvider shipmentToolCallbackProvider(ShipmentTools shipmentTools) {
        return MethodToolCallbackProvider.builder()
                .toolObjects(shipmentTools) // Export this adapter, not the service.
                .build();
    }
}
```

```mermaid
flowchart LR
    Service["ShipmentService"] --> Adapter["ShipmentTools"]
    Adapter --> Provider["ToolCallbackProvider"]
    Provider --> Registry["MCP tool registry"]
```

1. **ShipmentService** supplies the lookup that Spring injects into **ShipmentTools**. The lookup service itself is not exported.
2. **ShipmentTools** declares the public operation and its argument description. The configuration hands this particular bean to **ToolCallbackProvider**.
3. **ToolCallbackProvider** supplies the definition and invocation path to the **MCP tool registry**, the server's collection of available tools. Discovery and execution now refer to the same registered operation.

From the project root, start the application with `mvn spring-boot:run`. Configure a Streamable HTTP MCP client for `http://127.0.0.1:8080/mcp`. Discover the tools and call `shipment_status` with `{"orderId":"ORD-1042"}`. Look for `IN_TRANSIT` and `DHL` in the returned content. Then try `ORD-9999` and `1042`: one is a completed lookup with no matching record; the other must not reach the store.

**Key points**
- The server starter and a servlet transport are enough; no model dependency is needed.
- Use an explicit provider to control which annotated objects are exported.
- Validate arguments at the Java boundary even when clients see a schema.

## Under the Hood

There are two different paths to understand. Startup turns an annotated Java method into a registered tool. Runtime matches a request to that registered tool and invokes it. If a client cannot see `shipment_status`, start with registration. If it can see the tool but the call fails, start with request decoding, argument binding, or the service call.

### Startup: From Annotation to Registry

The line that exports the tool is the call to `toolObjects(shipmentTools)`, together with the registration of the provider as a bean. During context initialization, Spring constructs `ShipmentService` and injects it into `ShipmentTools`. It then passes the adapter to the configuration's `shipmentToolCallbackProvider` factory method.

The provider inspects the annotated method. Its metadata supplies the external name and descriptions; the Java signature supplies the parameter types used to produce the input schema. The Boot Maven parent configures compilation to retain Java parameter names. That matters because the exported key is `orderId`, not the argument's position in the Java method.

For this adapter, the provider supplies a `MethodToolCallback` with a `ToolDefinition` and the information needed to call `ShipmentTools.shipmentStatus`. The definition contains the public name, description, and input schema. The callback retains the method and target object, so the server does not have to scan the class to rediscover the method for each request.

Spring AI adapts the callback to the Java MCP SDK's server tool representation. The SDK's `McpSyncServer` is the synchronous server API selected here. The server has a collection of registered tool specifications: for each tool, it holds the advertised definition and the handler for executing it. The transport deals with HTTP and messages, not with Java annotations or shipment rules.

Boot creates the embedded Tomcat web server during the application context's `onRefresh()` phase, but removes its connectors there. The port opens when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after singleton construction. In this example, clients do not have to wait for the first request to trigger the tool registration shown above.

### Runtime: From Message to Method

MCP requests use **JSON-RPC**. A request that expects a response names a protocol method, includes an ID to correlate the response, and may include parameters. When a client connects, `initialize` negotiates protocol details and exchanges capabilities. A **capability** is an advertised feature, such as support for tools. The client then sends `notifications/initialized` to complete its side of the handshake. Subsequent calls in the same initialized MCP session do not repeat this exchange, even if they use a different HTTP connection.

```mermaid
sequenceDiagram
    participant C as Client
    participant H as WebMVC transport
    participant S as MCP server
    participant A as Registered MCP tool handler
    participant T as Tool callback
    participant J as ShipmentTools
    participant W as Shipment service
    C->>H: initialize
    H->>S: Dispatch initialize
    S-->>H: Version and capabilities
    H-->>C: Initialization response
    C->>H: notifications/initialized
    H->>S: Deliver notification
    C->>H: tools/list
    H->>S: Request tool definitions
    S-->>H: Registered definitions
    H-->>C: Tool names and schemas
    C->>H: tools/call for shipment_status with orderId
    H->>S: Dispatch named call
    S->>A: Invoke registered handler
    A->>T: Invoke callback with tool arguments
    T->>J: Bind orderId and invoke shipmentStatus
    J->>J: Validate orderId
    J->>W: Look up ORD-1042
    W-->>J: ShipmentStatus record
    J-->>T: ShipmentStatus record
    T-->>A: Converted callback output
    A-->>S: MCP call result
    S-->>H: MCP call result
    H-->>C: JSON-RPC response
```

1. **Client** sends `initialize` to **WebMVC transport**. The transport passes the decoded message to **MCP server**, which supplies the negotiated protocol details and server capabilities. **WebMVC transport** writes the initialization response back to **Client**.
2. **Client** sends `notifications/initialized`. **WebMVC transport** delivers it to **MCP server**. A JSON-RPC notification does not have a JSON-RPC result; it tells the server that the client finished its side of initialization.
3. **Client** sends `tools/list`. **WebMVC transport** dispatches it to **MCP server**, which reads the registered definitions without calling the shipment service. **WebMVC transport** returns the names and schemas to **Client**.
4. **Client** sends `tools/call` with the tool name `shipment_status` and `orderId` in the argument object. **WebMVC transport** passes the call to **MCP server**, which selects the registration for that name.
5. **MCP server** invokes the registered handler supplied by the Spring AI MCP adapter. The handler calls **Tool callback**, which binds the argument to the Java `String` parameter and invokes `ShipmentTools.shipmentStatus`. That method validates `ORD-1042` before asking **Shipment service** to look it up.
6. **Shipment service** returns a `ShipmentStatus` record through **ShipmentTools** to **Tool callback**. The callback converts the Java result, and the registered handler wraps that output as MCP call-result content. Do not assume that returning a Java record automatically publishes an MCP output schema or sets structured result content.
7. **MCP server** gives the call result to **WebMVC transport**. The transport writes the JSON-RPC response for **Client**, which matches it to the request ID.

There are two names in the call. The JSON-RPC method is `tools/call`; the operation selected by that method is `shipment_status`. A wrong protocol method and a wrong tool name therefore fail at different stages. Likewise, a JSON value that cannot be bound to a Java argument can fail before your method runs, while a string that binds successfully but fails the ID check is rejected inside your method.

Tomcat supplies servlet request threads to receive HTTP work. The transport and SDK handle message dispatch; do not infer that every callback runs on the same thread that first received the POST. The guarantee relevant to this example is narrower: once the synchronous Java callback starts, its caller cannot get the result until the method returns or fails. Blocking I/O inside `lookup` occupies its execution thread for the duration. Another request can enter the same singleton adapter concurrently, so a field such as `currentOrderId` would mix data across requests. Here the order ID stays local to the invocation, and the map is immutable.

### See It Yourself

Set breakpoints in `org.springframework.ai.tool.method.MethodToolCallbackProvider#getToolCallbacks`, `org.springframework.ai.tool.method.MethodToolCallback#call`, and `ShipmentTools#shipmentStatus`. Restart in the debugger and watch the provider supply callbacks during startup. If your client lists tools automatically during connection, inspect that exchange before triggering a call. Listing returns the definition without entering `shipmentStatus`. A call with `ORD-1042` reaches both the callback and your method. A call with `1042` can reach your method but must not enter `ShipmentService#lookup`. Compare the thread shown at the callback breakpoint across concurrent requests rather than assuming a thread name from the transport setting.

**Key points**
- Startup builds the schema and invocation path; runtime selects and uses them.
- `tools/list` reads definitions, while `tools/call` executes a named handler.
- A synchronous callback can run concurrently with other callbacks and can block its execution thread.

## Keep It Predictable Under Load

The in-memory example makes every lookup cheap. A deployed server may have to borrow a database connection, query the order store, and convert a larger response. A small slowdown at the store then lengthens calls. Longer calls hold execution capacity longer, so new calls wait even when they would normally be quick.

A **concurrency limit** caps the number of calls allowed to execute at once. An **admission wait** is the time a new call spends trying to get in. A timeout on the database query limits work after admission; it does not bound a separate queue in front of the query. You need to decide what the caller experiences at both points.

```mermaid
flowchart TD
    Call["Incoming tool call"] --> Check["Validate and authorize"]
    Check -->|Denied| Invalid["Reject before lookup"]
    Check -->|Allowed| Gate["Try a lookup slot"]
    Gate -->|No slot| Busy["Return busy"]
    Gate -->|Slot acquired| Lookup["Look up with a deadline"]
    Lookup -->|Completed| Result["Return shipment or not found"]
    Lookup -->|Failed| Failure["Return dependency failure"]
```

1. **Incoming tool call** goes through **Validate and authorize**. Check the argument and whether this caller may read the requested order. If authorization needs an external lookup, bound that work too.
2. A denied call goes to **Reject before lookup**. An allowed one reaches **Try a lookup slot**, where you decide whether to admit more database work.
3. If there is no slot, **Return busy** ends the call rather than adding another waiter at this gate. If the call obtains a slot, **Look up with a deadline** bounds how long the tool waits for the dependency. Verify separately that timed-out work stops.
4. A completed lookup reaches **Return shipment or not found**. A failed lookup reaches **Return dependency failure** instead. In either case, the service releases its slot when the work finishes.

Here is the wrong shape for a synchronous tool on a busy server. The limit is real, but if no permit is available, `acquire()` waits without a deadline until it obtains a permit or the caller is interrupted. They can consume execution threads without ever reaching the store. This class is a comparison example, not an additional exported tool.

```java
package com.example.shipping;

import java.util.concurrent.Semaphore;

public final class WaitingShipmentLookup {

    private final Semaphore slots = new Semaphore(8);
    private final ShipmentService shipmentService;

    public WaitingShipmentLookup(ShipmentService shipmentService) {
        this.shipmentService = shipmentService;
    }

    public ShipmentService.ShipmentStatus lookup(String orderId)
            throws InterruptedException {
        slots.acquire(); // No admission deadline; callers can pile up here.
        try {
            return shipmentService.lookup(orderId);
        }
        finally {
            slots.release();
        }
    }
}
```

An immediate admission decision is a better fit when the host can tell an operator the lookup is temporarily unavailable. Use one shared instance of this limiter per application process, not a new instance per request. This variant illustrates the gate only; it does not impose a storage deadline. If you wire it in, call it from the validated adapter in place of the direct service call.

```java
package com.example.shipping;

import java.util.concurrent.Semaphore;

public final class BoundedShipmentLookup {

    private final Semaphore slots = new Semaphore(8);
    private final ShipmentService shipmentService;

    public BoundedShipmentLookup(ShipmentService shipmentService) {
        this.shipmentService = shipmentService;
    }

    public ShipmentService.ShipmentStatus lookup(String orderId) {
        if (!slots.tryAcquire()) { // Reject now rather than waiting for a slot.
            throw new ShipmentLookupBusyException();
        }
        try {
            return shipmentService.lookup(orderId);
        }
        finally {
            slots.release();
        }
    }

    public static final class ShipmentLookupBusyException extends RuntimeException {

        public ShipmentLookupBusyException() {
            super("Shipment lookup is temporarily busy");
        }
    }
}
```

Eight is an illustrative limit, not a sizing recommendation. Choose it with the connection pool, the store's capacity, and other users of that store in mind. Four application replicas with eight permits each can have 32 lookups in progress. The semaphore neither coordinates replicas nor limits requests that have not yet reached it. Verify what happens at the HTTP entry point as well as inside the callback.

Set deadlines at the systems that actually wait. A client giving up after two seconds does not prove that the server's database work stopped after two seconds. In a database-backed implementation, budget separately for connection acquisition and query execution. Leave time to return the result. If the adapter throws a busy exception, verify how the MCP stack presents it to the host; a Java exception class is not a portable error contract. Do not pass raw SQL errors or internal exception details to clients.

A session is protocol state associated with a client across requests. When using a session-based deployment, verify that the reverse proxy preserves MCP headers and that requests can reach the instance holding the session. If a rolling restart loses that state, the client needs to initialize again. Also test with the actual proxy in the path: if the response uses server-sent events, a streaming HTTP response format, buffering at the proxy can make a completed tool call appear stalled.

Measure request failures separately from tool outcomes. Count busy rejections, missing orders, and dependency failures separately; measure lookup duration and total call duration. Do not use raw order IDs as metric labels, which would create a different metric series for each order. Validate the `Origin` header when present on Streamable HTTP requests, including on loopback. Before exposing this example beyond loopback, also authenticate the caller and authorize each order read. Knowing an order ID is not permission to read it.

**Key points**
- Bound admission and dependency execution separately.
- Size per-process concurrency limits against the shared store and replica count.
- Exercise the real proxy, session behavior, and failure responses before rollout.

## What an MCP Server Is NOT

```mermaid
flowchart LR
    Server["MCP server"] --> Model["Not the decision maker"]
    Server --> Api["Not every application endpoint"]
    Server --> Trust["Not a permission grant"]
```

1. **MCP server** is **Not the decision maker**. It advertises and executes operations; the host decides whether and when to request them.
2. **MCP server** is **Not every application endpoint**. The warehouse application can have many operations while publishing only `shipment_status` through MCP.
3. **MCP server** is **Not a permission grant**. Discovering a tool or supplying valid arguments does not authorize access to the corresponding data.

### Not the Decision Maker

The server does not choose when to call `shipment_status`, compose the operator's answer, or decide whether to retry a failure. That belongs to the host. A plain MCP client can exercise discovery and execution without a model, which makes it useful for testing the service independently of assistant behavior.

### Not a Mirror of Your REST API

Do not publish `execute_sql` or `request_any_url` to save yourself from designing tools. Those operations give the caller choices that the service should own, such as which fields to retrieve or which systems to contact. `shipment_status` gives an operator the facts needed for one task. Your existing REST API can continue to serve other consumers without making every endpoint discoverable through MCP.

### Not a Permission Grant

The tool description is guidance, not enforcement. A client can send any order ID regardless of what the description says. The local sample has no real customer data or authorization model. In a deployed system, apply authorization using the caller's identity and their access to the particular order. Decide whether revealing that a forbidden order exists would itself disclose information.

**Key points**
- The host chooses the tool; the server executes it.
- Publish bounded business operations rather than unrestricted primitives.
- Validate shape and check permission independently.

## Putting It All Together

Ship `shipment_status` as a small contract before adding more tools. Check discovery and execution through the same endpoint the host will use. Then test what changes when the order store becomes slow, the concurrency gate fills, or the connection is routed through a proxy. Each check isolates a different class of failure.

```mermaid
flowchart LR
    Start["Start the server"] --> List["Verify tool discovery"]
    List --> Call["Verify a known order"]
    Call --> Fail["Exercise failure paths"]
    Fail --> Deploy["Verify through the proxy"]
```

1. **Start the server** with `mvn spring-boot:run` and connect a Streamable HTTP client to `/mcp`. Initialization must finish before you judge whether tool calls work.
2. **Verify tool discovery** by listing tools. Look for `shipment_status`, its description, and the string argument named `orderId`. This catches a missing provider or an accidental schema change without needing the store.
3. **Verify a known order** by calling with `ORD-1042`. Check the status `IN_TRANSIT` and carrier `DHL`. Assert those facts, not the exact formatting of the enclosing MCP response.
4. **Exercise failure paths** with `ORD-9999`, `1042`, and, once a real store and gate are wired, simulated store failure and saturation. Verify that only the first means the order was not found.
5. **Verify through the proxy** with the intended authentication and routing. Check initialized requests across replicas and after a restart. This is where you catch deployment failures that a localhost test cannot see.

Record the expected tool name, argument, and result meanings as part of the service's release checks. A successful application startup is not proof that the right tools were registered. A successful `tools/list` is not proof that the store works. A successful single call is not proof that the server sheds load. Keep those checks separate so a failure tells you where to look.

The warehouse team now owns the part it can verify: a defined operation, a known path from protocol request to lookup, and a clear response when it cannot supply a fact. The host can change its prompts, its model, or the wording of its answer without forcing the warehouse team to change the tool.

**Key points**
- Verify discovery, execution, and overload as separate behaviors.
- Test the same transport and deployment path your host uses.
- Keep the public tool stable while the service implementation evolves.
