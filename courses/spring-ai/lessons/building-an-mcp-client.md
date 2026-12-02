# Building an MCP Client

A support engineer asks your Java application, “Where is order A-1042?” The language model can write a convincing reply, but it cannot see the order database. Your application needs to fetch the status before it can give a reliable answer.

Start with the case where Java already knows what to do: look up `A-1042`. Call the order service directly and check its reply. There is no reason to ask a model to choose an operation you have already chosen.

Now consider, “Help me answer this customer’s shipping question.” The model might need the order status, or it might be able to answer without it. You can offer it a **tool**, a named operation with a description and a definition of the arguments it accepts. The model can propose a call; it does not get permission to execute one.

The Model Context Protocol, or MCP, gives your Java application a common way to discover and call tools on another process. The same order lookup can serve both paths: a direct Java call for a known task, and a model-selected call that still has to pass your application’s access checks.

**An MCP client is the application-side component that establishes a protocol session with a server, discovers what the server offers, and sends requests such as tool calls.**

## Start With One Server and One Tool

Your team runs an order MCP server that advertises `lookup_order`. The tool accepts one string argument, `orderId`. For this lesson, it returns one text item containing the requested ID and a status, such as `A-1042:SHIPPED`. That is an agreement with this server, not a format MCP imposes.

An **input schema** describes the shape of a tool’s arguments. It can require an `orderId` string. It cannot say whether Ana may see the order that string identifies. That is **authorization**: checking what a known caller is allowed to do. Apply it to direct calls and model proposals alike.

A **transport** carries protocol messages between the client and server. Here, use **Streamable HTTP** so the order server can deploy separately from the support application. Its endpoint is `/mcp` in this example; use the path your server actually exposes.

```mermaid
flowchart LR
    D["Direct request"] --> A["Order access check"]
    M["Model proposal"] --> A
    A -->|Allowed| C["Order MCP client"]
    A -->|Denied| X["No remote call"]
    C -->|tools/call| S["Order MCP server"]
    S -->|Tool result| V["Result validation"]
```

1. **Direct request** supplies an order ID from the application workflow. Java chooses the operation.
2. **Model proposal** supplies a candidate order ID. The application, not the model, supplies the caller’s identity. Both paths reach **Order access check**.
3. On **Allowed**, the **Order MCP client** sends `tools/call` for the fixed tool to the **Order MCP server**. The server enforces the access rules it can verify.
4. On **Denied**, **No remote call** means neither the proposed order ID nor the call reaches the server.
5. The **Order MCP server** returns a tool result. **Result validation** checks for a reported error, the expected content format, and the requested order ID before treating the response as an order fact.

Get the direct path working first. It tells you whether the address, session, permissions, and result contract work without involving a prompt. Use model selection when the choice of operation is genuinely open. It adds a model round trip and another source of failure; it does not improve a lookup Java already knows it needs.

**Key points**
- A tool schema describes arguments, not permissions.
- Direct calls and model proposals should share the same execution policy.
- Prove the direct lookup before debugging model tool selection.

## Configure the Client and Expose One Tool

The example targets Spring Boot 4.2.0 and Spring AI 2.1.0. In a Maven project with the Boot parent and Boot Maven plugin configured, import the Spring AI **bill of materials** (BOM), which manages Spring AI dependency versions. The BOM does not select your Boot version. Before porting this example, check the Spring AI release’s supported Boot baseline and use `./mvnw dependency:tree` to inspect the resolved MCP Java SDK. Do not assume that starter properties or SDK imports from another release apply unchanged.

```xml
<dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-bom</artifactId>
            <version>2.1.0</version>
            <type>pom</type>
            <scope>import</scope>
        </dependency>
    </dependencies>
</dependencyManagement>

<dependencies>
    <dependency>
        <groupId>org.springframework.ai</groupId>
        <artifactId>spring-ai-starter-mcp-client</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.ai</groupId>
        <artifactId>spring-ai-starter-model-openai</artifactId>
    </dependency>
</dependencies>
```

Use one explicitly named Java client for orders. A positional check on `List<McpSyncClient>` proves how many clients you got, not which server they target. If you use the starter’s aggregate list elsewhere, `@Qualifier("mcpSyncClients")` selects that list rather than an unqualified collection of individual client beans. It still does not make an element the order client. Here, the qualifier selects the bean built from the order-specific address.

The starter can create clients and adapt remote tools into Spring AI callbacks. A **callback** is Java code Spring AI can run in response to a model tool proposal. In `application.yml`, turn off both automatic client creation and automatic callback publication. The manual `orders.mcp` settings belong to this application. In particular, `PT3S` means three seconds and is passed to the SDK explicitly; the equivalent setting for starter-created clients is `spring.ai.mcp.client.request-timeout`.

```yaml
spring:
  ai:
    mcp:
      client:
        enabled: false
        toolcallback:
          enabled: false
    openai:
      api-key: "${OPENAI_API_KEY}"

orders:
  mcp:
    url: "${ORDERS_MCP_URL:http://localhost:8081}"
    endpoint: /mcp
    request-timeout: "PT3S"
```

Put each public Java type in its own file. The **synchronous** client makes its calling thread wait for a result or failure. Spring initializes the named bean at startup and closes it when the application context shuts down. Set the URL from trusted deployment configuration, never from a request or a prompt.

```java
package com.example.orders;

import java.time.Duration;

import io.modelcontextprotocol.client.McpClient;
import io.modelcontextprotocol.client.McpSyncClient;
import io.modelcontextprotocol.client.transport.HttpClientStreamableHttpTransport;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Profile;

@SpringBootApplication
public class OrdersClientApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersClientApplication.class, args);
    }

    @Bean(initMethod = "initialize", destroyMethod = "close")
    McpSyncClient ordersMcpClient(
            @Value("${orders.mcp.url}") String url,
            @Value("${orders.mcp.endpoint}") String endpoint,
            @Value("${orders.mcp.request-timeout}") String timeout) {
        var transport = HttpClientStreamableHttpTransport.builder(url)
                .endpoint(endpoint)
                .build();
        return McpClient.sync(transport)
                .requestTimeout(Duration.parse(timeout))
                .build();
    }

    @Bean
    @Profile("mcp-probe")
    ApplicationRunner orderProbe(OrderLookup lookup) {
        return arguments -> {
            lookup.lookup("ana", "A-1042"); // Local fixture identity and order.
            System.getLogger(OrdersClientApplication.class.getName())
                    .log(System.Logger.Level.INFO, "Order fixture lookup verified");
        };
    }
}
```

`OrderLookup` does the actual access check. Its map is a fixture policy: Ana can read `A-1042`, and Ben can read `A-2051`. In a deployed application, use your order-access policy and get the caller name from the authenticated request, not its body. A **concurrency limit** caps simultaneous work. Here, a `Semaphore` supplies eight permits per application instance, and each call must acquire one before crossing the network.

```java
package com.example.orders;

import java.util.Map;
import java.util.Set;
import java.util.concurrent.Semaphore;
import java.util.regex.Pattern;

import io.modelcontextprotocol.client.McpSyncClient;
import io.modelcontextprotocol.spec.McpSchema.CallToolRequest;
import io.modelcontextprotocol.spec.McpSchema.TextContent;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

@Service
public final class OrderLookup {

    static final String TOOL_NAME = "lookup_order";

    private static final Pattern ORDER_ID = Pattern.compile("A-[0-9]{4}");
    private static final Map<String, Set<String>> FIXTURE_ACCESS = Map.of(
            "ana", Set.of("A-1042"),
            "ben", Set.of("A-2051"));

    private final Semaphore permits = new Semaphore(8);
    private final McpSyncClient client;

    public OrderLookup(@Qualifier("ordersMcpClient") McpSyncClient client) {
        this.client = client;
    }

    public boolean mayUse(String callerName) {
        return callerName != null && FIXTURE_ACCESS.containsKey(callerName);
    }

    public String lookup(String callerName, String orderId) {
        if (orderId == null || !ORDER_ID.matcher(orderId).matches()) {
            throw new IllegalArgumentException("Invalid order ID");
        }
        if (!mayUse(callerName) || !FIXTURE_ACCESS.get(callerName).contains(orderId)) {
            throw new SecurityException("Order access denied");
        }
        if (!permits.tryAcquire()) { // Reject excess work instead of queueing.
            throw new LookupBusyException();
        }
        try {
            var result = client.callTool(
                    new CallToolRequest(TOOL_NAME, Map.of("orderId", orderId)));
            if (Boolean.TRUE.equals(result.isError())) {
                throw new IllegalStateException("Order tool reported failure");
            }
            var content = result.content();
            if (content == null || content.size() != 1
                    || !(content.getFirst() instanceof TextContent text)) {
                throw new IllegalStateException("Unexpected order result");
            }
            String payload = text.text();
            if (!(orderId + ":PENDING").equals(payload)
                    && !(orderId + ":SHIPPED").equals(payload)) {
                throw new IllegalStateException("Unexpected order ID or status");
            }
            return payload;
        } finally {
            permits.release();
        }
    }

    public static final class LookupBusyException extends RuntimeException {

        public LookupBusyException() {
            super("Order lookup capacity exhausted");
        }
    }
}
```

A `ToolCallbackProvider` supplies callbacks that can be attached to a `ChatClient` request. The wrong shortcut is to pass an unfiltered provider built from the remote catalog. If the server adds a refund tool, that change can expose a new operation to the model without a change to your feature. This counterexample is not a Spring bean.

```java
package com.example.orders;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.tool.ToolCallbackProvider;

public final class UnrestrictedOrderAssistant {

    public String draft(ChatClient chat, ToolCallbackProvider remoteCatalog,
                        String question) {
        return chat.prompt()
                .user(question)
                .toolCallbacks(remoteCatalog.getToolCallbacks()) // Publishes the whole catalog.
                .call()
                .content();
    }
}
```

Instead, intersect discovery with an **allowlist**, the explicit set of tools this feature permits. The allowlist here is just `lookup_order` from `ordersMcpClient`. At startup, follow the `tools/list` cursor if more pages are available, but stop after eight pages in this example. A cursor is a server-supplied token for the next page. Finding the name establishes availability, not trust in the remote description or proof that its contract is unchanged. Define the model-facing description and argument type in Java.

```java
package com.example.orders;

import java.security.Principal;

import io.modelcontextprotocol.client.McpSyncClient;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.tool.ToolCallback;
import org.springframework.ai.tool.ToolCallbackProvider;
import org.springframework.ai.tool.function.FunctionToolCallback;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Service;

@Service
@Profile("!mcp-probe")
public final class OrderAssistant {

    private final ChatClient chat;
    private final OrderLookup lookup;

    public OrderAssistant(ChatClient.Builder builder, OrderLookup lookup,
                          @Qualifier("ordersMcpClient") McpSyncClient client) {
        requireLookupTool(client);
        this.chat = builder.build();
        this.lookup = lookup;
    }

    public String draftReply(Principal caller, String question) {
        String callerName = caller == null ? null : caller.getName();
        if (!lookup.mayUse(callerName)) {
            throw new SecurityException("Order assistance denied");
        }

        ToolCallback callback = FunctionToolCallback
                .builder(OrderLookup.TOOL_NAME, (LookupInput input) -> {
                    return lookup.lookup(callerName, input.orderId()); // Checks the proposed ID.
                })
                .description("Look up the shipping status of an order by its ID.")
                .inputType(LookupInput.class)
                .build();
        ToolCallbackProvider approved = () -> new ToolCallback[] {callback};

        return chat.prompt()
                .user(question)
                .toolCallbacks(approved.getToolCallbacks())
                .call()
                .content();
    }

    private static void requireLookupTool(McpSyncClient client) {
        String cursor = null;
        for (int pageNumber = 0; pageNumber < 8; pageNumber++) {
            var page = client.listTools(cursor); // A null cursor requests only the first page.
            if (page.tools().stream().anyMatch(tool -> OrderLookup.TOOL_NAME.equals(tool.name()))) {
                return;
            }
            cursor = page.nextCursor();
            if (cursor == null) {
                break;
            }
        }
        throw new IllegalStateException("Approved order tool not found");
    }

    public record LookupInput(String orderId) {
    }
}
```

```mermaid
flowchart LR
    L["Discovered tool names"] --> F["Feature allowlist"]
    F --> P["Request callback provider"]
    I["Authenticated caller"] --> P
    P --> C["ChatClient"]
    C -->|Proposed order ID| A["Guarded lookup"]
```

1. **Discovered tool names** come from the named order client. The **Feature allowlist** accepts only `lookup_order` and fails startup if discovery cannot confirm it within the page limit.
2. An **Authenticated caller** who may use the feature gets a **Request callback provider** for that call only. It captures the trusted caller name; the model-facing schema has no identity field.
3. The **Request callback provider** gives **ChatClient** one callback, not the server catalog.
4. If the model proposes an order ID, **ChatClient**’s tool execution path enters **Guarded lookup** through that callback. The local callback checks arguments and authorization before any remote execution. On denial, there is no MCP invocation.

With a development order server running, use the `mcp-probe` profile, a named configuration mode that skips the assistant and runs the fixture lookup:

```bash
./mvnw spring-boot:run -Dspring-boot.run.profiles=mcp-probe
```

The combined project still needs its model configuration, including `OPENAI_API_KEY`, but the probe makes no model call. For a model-free project, omit the model dependency, its configuration, and the assistant. In the combined project, `draftReply` returns prose, not verified order data: the model may choose not to call a tool at all.

**Key points**
- Qualify the order client by name and bind it to the order endpoint.
- Discover remote availability, then explicitly publish only feature-approved callbacks.
- Check caller permissions again against the actual arguments before sending `tools/call`.

## Under the Hood

MCP messages use **JSON-RPC**. A request has a method and a request ID. The peer returns either a result or an error with the matching ID. A notification has a method but no request ID of its own, so it has no matching JSON-RPC response. An MCP **session** is the protocol relationship established by initialization; it is not the same thing as an open HTTP connection.

```mermaid
sequenceDiagram
    participant G as Lookup
    participant C as Sync Client
    participant A as Async Client
    participant R as JSON-RPC Client Session
    participant T as Transport
    participant S as Server
    Note over C,S: Startup initialization
    C->>A: initialize
    A->>R: Request initialize
    R->>T: Send initialize with tracked request ID
    T->>S: POST initialize
    S-->>T: Initialize result with matching ID
    T-->>R: Deliver initialize reply
    R-->>A: Complete matching request
    A->>A: Check selected version (stop if unsupported)
    A->>R: Request initialized notification
    R->>T: Send notifications/initialized without a request ID
    T->>S: POST notifications/initialized
    Note over T,S: Accepted POST gets HTTP 202, not a JSON-RPC reply
    A-->>C: Initialization completes
    Note over G,S: Tool call after local checks and permit acquisition
    G->>C: callTool
    C->>A: callTool
    A->>R: Request tools/call
    R->>T: Send tools/call with tracked request ID
    T->>S: POST tools/call
    S-->>T: Result or RPC error
    T-->>R: Deliver reply
    R-->>A: Complete or fail matching request
    A-->>C: Complete or fail
    C-->>G: Return or throw
```

1. During bean initialization, Spring invokes `initialize` on **Sync Client**, `McpSyncClient`. The wrapper delegates to **Async Client**, `McpAsyncClient`, and waits.
2. **Async Client** supplies its proposed protocol version, client information, and capabilities. The **JSON-RPC Client Session** assigns a request ID, tracks the pending `initialize`, and hands the message to **Transport**, here `HttpClientStreamableHttpTransport`.
3. **Transport** sends the request to **Server** as an HTTP POST.
4. **Server** returns a selected protocol version, server information, and capabilities. A capability indicates support for a protocol feature, not authorization.
5. If the HTTP response establishes a session ID, **Transport** retains it. It delivers the JSON-RPC reply to the **JSON-RPC Client Session**, which matches the response ID and completes the pending request.
6. **Async Client** checks that it supports the selected version. If unsupported, initialization fails. Otherwise, the **JSON-RPC Client Session** passes `notifications/initialized` to **Transport** without a request ID.
7. **Transport** sends the notification to **Server**. An accepted Streamable HTTP notification POST receives HTTP `202` with no body, not a JSON-RPC result.
8. **Async Client** completes initialization and releases **Sync Client** from the startup wait.
9. After checking the arguments and caller access and acquiring a permit, **Lookup** calls `McpSyncClient.callTool` with the approved tool name and argument map.
10. **Sync Client** delegates to **Async Client** and blocks the caller.
11. The **JSON-RPC Client Session** registers the pending `tools/call` by request ID before handing the message to **Transport**.
12. **Transport** sends the request to **Server**. Subsequent Streamable HTTP requests carry the negotiated protocol version and the session ID if one was issued.
13. **Server** executes the tool and returns a result, or returns a JSON-RPC error if the call fails at the protocol layer.
14. **Transport** delivers the reply to the **JSON-RPC Client Session**, which uses the response ID to find the pending call regardless of reply order.
15. The async operation completes or fails, unblocking **Sync Client**. A tool result with `isError` set is still a result at this layer.
16. **Sync Client** returns or throws to **Lookup**. `OrderLookup` checks the tool error flag and the business payload separately.

Startup builds and initializes the reusable client. `OrderAssistant` then uses `McpSyncClient.listTools` for discovery, a separate protocol exchange that runs no tools. A lookup does not initialize again or list tools first. At runtime the SDK needs pending completions keyed by request ID, not a queue that assumes replies come back in send order. Network I/O can progress on other threads; the thread calling the synchronous API still waits.

On the model path, `ChatClient` sends the callback’s tool definition to the model, not a Java object the model can invoke. If the model returns a proposed call, Spring AI’s tool calling machinery, through `ToolCallingManager`, resolves the named `ToolCallback`. `FunctionToolCallback` converts the proposed arguments into `LookupInput` and calls the Java function. Only after `OrderLookup` checks the arguments, authorizes the caller, and acquires a permit does the `tools/call` portion of the sequence begin. A successful callback result can go back to the model to inform its next response.

The catalog can change after startup. If the server advertises tool-list change support, it can send `notifications/tools/list_changed`. Treat that as a signal to invalidate and refresh discovery, not as permission to expose newly advertised tools. On HTTP, the notification needs a live delivery path, and your application needs a handler. If you cannot rely on delivery, use bounded periodic refresh. Reapply the allowlist to each refreshed catalog; a tool removed after a prompt was sent can still fail when called.

### See It Yourself

Set breakpoints in `McpSyncClient.initialize`, `McpAsyncClient.initialize`, and `McpSyncClient.callTool`. Run the probe. The first two stops occur during bean initialization; the third occurs when the runner uses the ready client. Then run without the probe profile, watch `McpSyncClient.listTools` during assistant creation, and put a breakpoint at the access check in `OrderLookup`. Try a model proposal for an order the caller cannot read. The access check should run, but `callTool` should not.

On the development server, log JSON-RPC method names and request IDs, not arguments or credentials. Compare the IDs for `initialize`, `tools/list`, and `tools/call`. `notifications/initialized` has no ID of its own.

**Key points**
- Initialization negotiates protocol features; discovery and tool calls are separate exchanges.
- The async path correlates replies by ID; the synchronous wrapper waits.
- Spring AI executes a local callback. The model never connects to the MCP server.

## Choose a Transport and Plan for Failure

Choose **stdio**, or standard input and output, for a local server distributed with your application or developer tool. The client typically launches and owns the child process. Protocol messages use its input and output pipes; write server logs to standard error, because ordinary log text on standard output can corrupt the protocol stream. Deploy the executable, its dependencies, and its process permissions with the client.

Use **legacy HTTP/SSE** only for an existing server that requires it. SSE, or server-sent events, is a stream of text events on an HTTP response. In this deprecated transport, the client opens an SSE stream to receive server messages, and the server tells it where to POST client messages. You deploy the server independently and have to keep the receive stream working through your proxies.

Prefer **Streamable HTTP** for a new independently deployed server. The client POSTs to one MCP endpoint; a request can receive JSON or an SSE response. The same endpoint can optionally support a GET stream for receiving events. A **stateful** server can issue an `Mcp-Session-Id` and retain context between requests. Put requests for that session on a replica that can see its state, using load-balancer affinity or shared state. Affinity means routing related requests to an appropriate replica, not hoping the same socket stays open. A **stateless** deployment does not require that per-session state or affinity; it can distribute requests among equivalent replicas. Neither a session ID nor affinity authenticates the caller.

```mermaid
flowchart TD
    F["Stream or session failure"] --> E{"Prior session rejected?"}
    E -->|Yes| N["Initialize a fresh session"]
    E -->|Yes, and an earlier reply is missing| U["Classify missing reply"]
    E -->|No| R{"Stream can resume?"}
    R -->|Yes| G["Resume event delivery"]
    R -->|No| U
    G -->|Reply still missing| U
    N --> C["Rediscover approved tools"]
    C -->|For future calls| P["Publish replacement client"]
    U -->|Write outcome unclear| W["Reconcile without replay"]
```

1. On **Stream or session failure**, check **Prior session rejected?** A Streamable HTTP `404` on a known endpoint for a request carrying a previously issued session ID tells you to start a new session. An initial `404` without that context could simply mean the URL is wrong.
2. On **Yes**, **Initialize a fresh session** without the old ID. **Rediscover approved tools** and **Publish replacement client** for future calls. Separately, if an earlier reply is still missing, **Classify missing reply**. Replacing the session neither resolves that call’s outcome nor resubmits it.
3. On **No**, ask **Stream can resume?** If the server supports resumption and you have the last received event ID, **Resume event delivery** with a GET and `Last-Event-ID` for the same session. Do not send another `tools/call` merely to reopen a stream.
4. If resumption is not available or the reply is still missing, **Classify missing reply**. A read-only lookup may be eligible for a bounded retry. If a write outcome is unclear, **Reconcile without replay**: check the business outcome instead of issuing the mutation again.

The sample fails startup if client initialization fails. In normal mode, it also fails if startup discovery cannot confirm `lookup_order`, but finding the tool does not prove that it can retrieve orders. In `mcp-probe` mode, the startup runner instead requires a successful fixture lookup. The sample does not replace its client at runtime. In a long-lived service, give a connection owner responsibility for recovery. Let one caller trigger a replacement while others fail promptly or wait within their deadlines. Publish the new client only after initialization and catalog verification, and retire the old one without handing new work to it. Otherwise, an expired session can turn a burst of requests into a burst of handshakes.

Separate failure layers when you decide what to report or retry. An **HTTP status** describes the HTTP exchange, such as `401` for missing or invalid authentication or `404` for the expired session case. A **JSON-RPC error** describes a protocol request failure: `-32601`, for example, means the RPC method is not found, not that an order does not exist. A normal JSON-RPC result can contain **`isError: true`**, indicating that the tool reports failure. Even a result without that flag can fail your business validation, as when the reply names the wrong order. None of these is a confirmed “order not found.”

A **deadline** is the latest time the result is useful. The example’s three-second request timeout bounds how long the SDK waits for an individual request, not the whole model interaction. Give model calls and MCP calls room inside the same user deadline. MCP has a cancellation notification, `notifications/cancelled`, that can reference an in-flight request by ID. Verify whether your SDK and transport send it on timeout; a local timer is not proof a notification reached the server. Even if it did, the server may have finished or may be unable to stop the work.

A lost reply to a refund request does not mean the refund failed. Reconcile using the refund’s business reference. If the write’s outcome remains uncertain, retry only under a documented guarantee that repeating the same operation is safe, such as idempotent operation semantics or server-side deduplication. If the guarantee depends on an **idempotency key**, reuse the key sent on the original attempt and retry only while the deduplication guarantee still applies. The JSON-RPC request ID correlates messages; it does not deduplicate business work across sessions.

The semaphore bounds local waiting work, not remote execution after a timeout. Four replicas with eight permits each can admit 32 simultaneous local calls on this path. The order server needs its own capacity limit. Record elapsed time and classify timeout, local rejection, HTTP error, RPC error, and tool error under the fixed connection and tool names. Leave customer data and tokens out of those records.

**Key points**
- Choose transport by process ownership and deployment, not by the shape of the Java API.
- Resume an event stream when supported; initialize a new session when the old one expires.
- Bound waits and concurrency separately, and never infer write failure from a missing reply.

## What an MCP Client Is NOT

```mermaid
flowchart LR
    M["Model proposal"] --> A["Application policy"]
    A -->|Allowed: send request| S["Server authorization"]
    A -->|Denied| D["No tool invocation"]
    S -->|Allowed| E["Tool execution"]
    S -->|Denied| D
    E -->|Tool result| B["Application result validation"]
    B -->|Passes checks| V["Validated data"]
```

1. **Model proposal** supplies a suggested action, not authority to execute it.
2. **Application policy** checks the proposed operation and arguments against the caller’s permissions. On **Denied**, the application does not send a tool call.
3. On **Allowed**, the client sends the request and **Server authorization** evaluates the identity and rights the server can verify. The tool executes only if the server permits it.
4. **Application result validation** checks the tool error flag, format, and business payload before treating the result as **Validated data**.

### Not a Model

The MCP client sends protocol messages. It does not decide what the support engineer meant or whether to look up an order. Use Java to choose predictable operations; use a model where interpreting the question is part of the job.

### Not an Authorization System

Authentication establishes who a caller is; authorization establishes what that identity may do. If the order server receives only a shared service identity, it cannot independently tell Ana from Ben. Keep the caller check in the application and give the service identity only the permissions it needs.

### Not a Trust Stamp for Returned Content

A trusted server can return untrusted text, such as a customer note telling the model to call a refund tool. Treat the note as data, not an instruction. A tool result cannot add a callback to the allowlist or bypass the access check on the model’s next proposal.

**Key points**
- The model proposes, the application authorizes, and the client sends.
- Server trust does not confer trust on every returned string.
- Apply the same policy to every proposal, including follow-up calls.

## Putting It All Together

Exercise both paths before release. Use the direct fixture probe to isolate the MCP session and reply contract. Then use a controlled model response that proposes `lookup_order` with specific arguments. You want to test the execution boundary, not whether a live model happens to make the expected choice during a test run.

```mermaid
flowchart LR
    P["Client startup and direct probe"] --> M["Model boundary test"]
    M --> F["Session and failure tests"]
    F --> R["Release order assistance"]
```

1. During **Client startup and direct probe**, Spring initializes the named client first. The runner then calls `OrderLookup`, which checks the fixture caller’s access and validates the order reply.
2. **Model boundary test** confirms the model receives only `lookup_order`. Have Ana’s request propose `A-2051` and assert that the server sees no call. Also test a malformed ID and a permitted ID with a mismatched reply.
3. **Session and failure tests** distinguish a tool-reported error, a slow call, and an expired session. For a long-lived implementation, verify that concurrent requests trigger one recovery attempt and that a lost write reply does not trigger another write.
4. **Release order assistance** only when the feature can distinguish verified status from unavailability. Test that hitting the local capacity limit rejects promptly and that permits are released after both success and failure.

If a workflow requires a factual status, return the checked result from `OrderLookup` or track that result separately from the model’s draft. A draft that sounds certain is not evidence that the callback ran. When you add another tool, decide its server, caller policy, result contract, side effects, and deadline before adding it to any model request.

**Key points**
- Test the direct contract, the model boundary, and session recovery separately.
- Assert that denied calls never reach the order server.
- Show verified status or report unavailability; do not substitute model confidence for evidence.
