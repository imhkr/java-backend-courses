# MCP Fundamentals

A Java service handles shipping questions. When someone asks, “Where is shipment `SHP-1042`?”, the service can look up the answer. The hard part is giving the language model access to that lookup without giving it database credentials or teaching every AI application how the shipping system works.

The first version registers a Java method as a tool, an operation the model can ask the application to run. That works while one application owns both the conversation and the lookup. When the support console and an incident assistant need the same operation, they can share a shipping client library and tool definition. MCP offers a different option: shipping can publish the contract for both applications to discover at runtime.

Move the lookup into a separate shipping process. Shipping now publishes an operation named `shipment_status` and describes its input and output. The support application learns what is available at runtime and decides which operations the model may request. Shipping still decides whether the caller may read a particular shipment.

The new boundary makes some questions more important. What does the support application know before the first model request? Which process actually executes the lookup? If the connection drops after shipping receives a request, what can the caller safely conclude?

**Model Context Protocol (MCP) is a protocol that lets an AI application discover and use capabilities exposed by another process through a defined message exchange.**

## The Boundary MCP Gives You

The **host** is the AI application that owns the conversation and decides what the model can access. An **MCP client** is the part of that host responsible for communicating with one MCP server. An **MCP server** publishes capabilities and implements them, either itself or by calling a backend service. A host can have several clients without giving any one server access to the other servers.

The **model** is not the MCP client. It receives descriptions of the tools the host has selected and can produce a request to use one. The host interprets that request, applies its own rules, and makes the MCP call. This distinction matters in an incident: a model can propose an operation, but the host is the component that actually sends it.

```mermaid
flowchart LR
    User["Support agent"] --> Host["Support host"]
    Host -->|"Selected tools and conversation"| Model["Model"]
    Model -->|"Proposed tool call"| Host
    Host -->|"Approved invocation"| Client["Shipping MCP client"]
    Client <-->|"MCP messages"| Server["Shipping MCP server"]
    Server <-->|"Shipment lookup"| Store["Shipping data"]
```

1. **Support agent** sends a question to **Support host**, which owns the conversation.
2. **Support host** sends the conversation and selected tool descriptions to **Model** so it can decide whether a lookup would help.
3. **Model** sends a proposed tool call back to **Support host**. The proposal is data; it does not execute anything.
4. **Support host** sends an approved invocation to **Shipping MCP client**, which knows how to communicate with the shipping server.
5. **Shipping MCP client** and **Shipping MCP server** exchange MCP messages for setup, discovery, and invocation. Results travel back through the client.
6. **Shipping MCP server** queries **Shipping data** after checking the request. The data source returns the shipment record to the server, not to the model.

MCP defines three commonly used server capabilities. A **tool** is an operation with a name and an input schema, a machine-readable description of its arguments. A **resource** is readable content identified by a URI, such as `shipping://policies/delivery`. A **prompt** is a named message template that the host can request, such as a checklist for investigating a late delivery. Fetching a prompt does not run the model. Reading a resource does not automatically add it to the conversation.

Use a tool when shipping needs to validate an argument, check access, and perform a lookup. Use a resource when the host needs to read an identifiable piece of content. Use a prompt when someone needs to select a reusable starting point. A host can choose to expose only tools; a server does not have to publish all three kinds of capability.

The **transport** is how MCP messages move between processes. The standard I/O transport, called **stdio**, commonly connects a host to a subprocess through its input and output streams. Streamable HTTP carries MCP messages over HTTP and can use **Server-Sent Events (SSE)**, a streaming HTTP response format. Streamable HTTP is not the same transport as the older HTTP with SSE design. Either transport can present the same tool to the host without changing what `shipment_status` means.

**Key points**
- The model proposes a tool call; the host decides whether to send it.
- Tools, resources, and prompts are distinct capabilities, not interchangeable routes.
- Choose a transport for the process boundary, not for the tool’s business meaning.

## See the Contract on the Wire

Start with two messages rather than a complete application. MCP uses **JSON-RPC 2.0**, a message format in which a request names a method and supplies an ID to match it to a response. A **notification** has no request ID and expects no JSON-RPC response. Each JSON block here shows one message body, independent of its transport.

Before discovery, the client and server agree on a protocol version and declare their supported capabilities. A **capability** says what kinds of protocol operations a peer supports. It does not enumerate tools or grant permission to use them. The next examples assume that initialization has finished and the server declared tool support.

```mermaid
sequenceDiagram
    participant Client
    participant Server
    Client->>Server: Discover tools
    Server-->>Client: Return tool definitions
    Client->>Server: Call shipment status
    Server-->>Client: Return shipment result
```

1. **Client** sends `tools/list` to **Server** to discover the operations it publishes.
2. **Server** returns tool definitions, including the argument schema, so **Client** can inspect the contract before calling anything.
3. **Client** sends `tools/call` to **Server** with the exact published name and an argument object.
4. **Server** returns a shipment result to **Client**. This result is separate from any answer the host later asks a model to write.

The discovery request uses ID `17`. The IDs here are chosen by the client; they are not shipment IDs, permission tokens, or instructions to deduplicate work.

```json
{
  "jsonrpc": "2.0",
  "id": 17,
  "method": "tools/list"
}
```

In this example the server returns one definition. `inputSchema` tells the caller that `shipmentId` is a required string. `outputSchema` describes the structured data returned on success. Neither tells the caller whether a given shipment belongs to the current account.

```json
{
  "jsonrpc": "2.0",
  "id": 17,
  "result": {
    "tools": [
      {
        "name": "shipment_status",
        "description": "Read the current status of a shipment by ID.",
        "inputSchema": {
          "type": "object",
          "properties": {
            "shipmentId": {
              "type": "string"
            }
          },
          "required": ["shipmentId"],
          "additionalProperties": false
        },
        "outputSchema": {
          "type": "object",
          "properties": {
            "shipmentId": {
              "type": "string"
            },
            "status": {
              "type": "string"
            }
          },
          "required": ["shipmentId", "status"],
          "additionalProperties": false
        }
      }
    ]
  }
}
```

Discovery can return multiple pages. When the server includes a `nextCursor`, the client uses that opaque value as the `cursor` on the next list request. “Opaque” means copy it as returned rather than parsing it or trying to calculate the next value. A host that reads only the first page can mistakenly conclude that a tool does not exist.

Invocation uses a different request ID. The method is still `tools/call`; `shipment_status` is a parameter, not a JSON-RPC method name.

```json
{
  "jsonrpc": "2.0",
  "id": 18,
  "method": "tools/call",
  "params": {
    "name": "shipment_status",
    "arguments": {
      "shipmentId": "SHP-1042"
    }
  }
}
```

The server returns both structured data and text. The host can decode `structuredContent` without trying to extract fields from a sentence. The text gives a client that reads content blocks something useful to display or pass on.

```json
{
  "jsonrpc": "2.0",
  "id": 18,
  "result": {
    "content": [
      {
        "type": "text",
        "text": "{\"shipmentId\":\"SHP-1042\",\"status\":\"IN_TRANSIT\"}"
      }
    ],
    "structuredContent": {
      "shipmentId": "SHP-1042",
      "status": "IN_TRANSIT"
    },
    "isError": false
  }
}
```

There are three distinct outcomes to handle. A transport failure means the client did not get a usable exchange. A top-level JSON-RPC `error` reports a protocol-level failure, such as a method the peer does not implement. A `tools/call` result with `isError: true` reports that the tool did not complete successfully, for example because an argument failed a business rule. An HTTP response can succeed while the tool result reports failure. Do not count a shipment lookup as successful just because the HTTP status is `200`.

**Key points**
- `tools/list` discovers contracts; `tools/call` invokes a named contract.
- The JSON-RPC ID matches a response to its request, not a retry to prior work.
- Transport success, protocol success, and tool success are different outcomes.

## Under the Hood

To isolate MCP from model behavior, call the tool directly from Java first. This probe accepts an existing, initialized `McpSyncClient` from the MCP Java SDK. In a Spring AI application, the dependency version comes from `org.springframework.ai:spring-ai-bom` and the client starter is `org.springframework.ai:spring-ai-starter-mcp-client`. No model starter is needed for this direct call. The probe does not construct a transport, claim ownership of the client, or close a connection that other code may be using.

```java
package com.example.shipping;

import java.util.Map;

import io.modelcontextprotocol.client.McpSyncClient;
import io.modelcontextprotocol.spec.McpSchema.CallToolRequest;
import io.modelcontextprotocol.spec.McpSchema.CallToolResult;

public final class ShipmentStatusProbe {

    private final McpSyncClient shippingClient;

    public ShipmentStatusProbe(McpSyncClient shippingClient) {
        this.shippingClient = shippingClient;
    }

    public CallToolResult lookup(String shipmentId) {
        return shippingClient.callTool(
                new CallToolRequest("shipment_status", Map.of("shipmentId", shipmentId)));
    }
}
```

The object constructed in `lookup` is a `CallToolRequest`, not a model prompt. Its two main pieces are a tool name and a map of arguments. The return value is a `CallToolResult`, not a natural-language answer. A hosting application still needs to inspect the error flag and decide which result content it wants to use.

```mermaid
sequenceDiagram
    participant App as Java app
    participant Sync as Sync client
    participant Async as Async client
    participant Session
    participant Server
    App->>Sync: Initialize
    Sync->>Async: Delegate initialization
    Async->>Session: Prepare initialize request
    Session->>Server: Send initialize
    Server-->>Session: Return version and capabilities
    Session-->>Async: Match initialize response
    Async->>Session: Send initialized notification
    Session->>Server: Send notifications initialized
    App->>Sync: Call shipment status
    Sync->>Async: Delegate tool call
    Async->>Session: Prepare tools call request
    Session->>Server: Send tools call
    Server-->>Session: Return tool result
    Session-->>Async: Match call response
    Async-->>Sync: Complete with result
    Sync-->>App: Return tool result
```

1. **Java app** starts initialization on **Sync client**, the `McpSyncClient` facade. This represents the application's setup phase, whether lifecycle code invokes it directly or delegates setup to Spring.
2. **Sync client** delegates initialization to **Async client**, `McpAsyncClient`. The synchronous caller waits for completion instead of composing an asynchronous result.
3. **Async client** gives **Session** the initialization request. The payload includes a proposed protocol version, client information, and client capabilities.
4. **Session** sends `initialize` to **Server** through the chosen transport. The session associates the request ID with the completion awaiting the reply.
5. **Server** returns its selected protocol version, server information, and declared capabilities to **Session**.
6. **Session** matches that reply to the pending initialization and hands it to **Async client**, which checks the version and records the server information it needs.
7. **Async client** gives **Session** the `notifications/initialized` notification after accepting the initialization response.
8. **Session** sends that notification to **Server**. There is no JSON-RPC reply to correlate for this message.
9. **Java app** later calls **Sync client** with the name `shipment_status` and the arguments from the probe. Discovery, if needed, happens between initialization and this call; the diagram leaves it out to show the invocation path.
10. **Sync client** delegates to **Async client** and waits for the call outcome.
11. **Async client** asks **Session** to send a `tools/call` request, including the tool name and argument map.
12. **Session** assigns the exchange a request ID and sends it to **Server**. The server dispatches `tools/call`, resolves the named tool, and runs its handler.
13. **Server** returns the outcome to **Session**, carrying the original request ID so it can be distinguished from other replies on the transport.
14. **Session** finds the pending call for that ID and delivers the matching response to **Async client**. Matching by ID, not arrival order, keeps concurrent replies from being handed to the wrong callers.
15. **Async client** completes with a decoded `CallToolResult` when the protocol exchange succeeds; this completes the work that **Sync client** is waiting on.
16. **Sync client** returns the result to **Java app**. A valid result can still carry `isError: true`.

### What Exists Before the First Call

At construction time there is a client object, a transport binding, and session machinery to track exchanges. Initialization adds the peer’s protocol version and capabilities. Discovery adds a catalog of tool definitions if the host chooses to fetch one. These are three separate steps: having a Spring bean is not proof that negotiation succeeded, and a successful handshake is not proof that a particular tool is available.

With Spring AI tool calling, a **tool callback** is the Java-side adapter that connects a published tool definition to an executable operation. An MCP-backed callback represents a remote tool rather than a local business method. When the host includes that definition in a model request, the model sees the description and input schema, not the MCP connection. When the host executes the callback, the invocation crosses the client boundary traced above.

The Model Context Protocol session tracks in-flight requests by ID. With stdio, the bytes travel through pipes and the SDK must read replies while the synchronous caller waits. With Streamable HTTP, the HTTP implementation handles network I/O and can deliver a reply from a stream. The exact I/O threads depend on the transport. What stays true is that calling the synchronous facade occupies the caller until the exchange finishes; it does not require the reply to be read on that same thread.

### What Happens After the Tool Returns

In a model-backed conversation, the host associates the result with the model’s original tool request. That correlation is separate from the JSON-RPC request ID. The host can then send the relevant result back to the model in a follow-up request. The server has finished its part once it returns the tool result; it does not write the assistant’s reply.

A slow shipping lookup therefore has two costs. It keeps the host waiting for the tool, and it delays the next model request that can produce an answer. Forwarding a thousand shipment events to the model when the answer needs only a status makes the follow-up input larger. If the server returns those events, the host can still forward only the status. A compact result improves the contract for both direct Java callers and model-backed hosts.

### See It Yourself

Set breakpoints in `McpSyncClient.callTool` and `McpAsyncClient.callTool`. Invoke `ShipmentStatusProbe.lookup("SHP-1042")` from a development host with an initialized shipping client. Watch the request name and arguments pass from the facade to the asynchronous client, then inspect the returned `CallToolResult`. To see correlation, capture test-only message bodies at a local HTTP endpoint and compare the ID on each request and response. On stdio, send diagnostic logs to standard error; writing them to standard output can corrupt the protocol stream you are trying to inspect.

**Key points**
- Construction, initialization, and discovery produce different application state.
- A synchronous call waits on asynchronous protocol work; it does not drive the model.
- JSON-RPC correlation and model tool-call correlation belong to different boundaries.

## Keep the Boundary Safe Under Load

An MCP server can return a catalog, but only the host can decide which tools belong in a model request. Giving the model the entire catalog creates unnecessary choices and may expose operations the conversation does not need. Restricting the catalog helps, but it is not the same as authorizing a particular invocation. Shipping still must check whether the authenticated caller may access `SHP-1042`.

```mermaid
flowchart TD
    Proposal["Proposed call"] --> Check["Host policy check"]
    Check -->|"Denied"| Stop["Stop without dispatch"]
    Check -->|"Allowed"| Dispatch["Dispatch with a deadline"]
    Dispatch --> Server["Server checks access and runs lookup"]
    Server -->|"Usable result"| Return["Return selected fields"]
    Server -->|"Rejection or failed lookup"| Failure["Report tool failure"]
    Dispatch -->|"No reply by deadline"| Unknown["Report unknown execution outcome"]
```

1. **Proposed call** enters **Host policy check**, where the host checks the tool name and arguments before sending anything.
2. On **Denied**, **Host policy check** goes to **Stop without dispatch**. No MCP invocation is made.
3. On **Allowed**, **Host policy check** goes to **Dispatch with a deadline**. The deadline is the latest time the host is willing to wait for an outcome.
4. **Dispatch with a deadline** sends the operation to **Server checks access and runs lookup**. The server uses the authenticated identity and its own data to decide whether to do the work.
5. On **Usable result**, **Server checks access and runs lookup** leads to **Return selected fields**. The host gives the conversation only the data it needs.
6. On **Rejection or failed lookup**, **Server checks access and runs lookup** leads to **Report tool failure**. The host does not turn the rejection into a made-up status.
7. On **No reply by deadline**, **Dispatch with a deadline** leads to **Report unknown execution outcome**. The host knows it did not receive an answer in time; it does not know whether the server ran the operation.

### Wrong: Treat a Model Proposal as Permission

This dispatcher makes any tool name reachable if the application can send a request for it. Typing `Map<String, Object>` does not validate arguments, and looking up a definition earlier does not make the operation appropriate for this conversation.

```java
package com.example.shipping;

import java.util.Map;

import io.modelcontextprotocol.client.McpSyncClient;
import io.modelcontextprotocol.spec.McpSchema.CallToolRequest;
import io.modelcontextprotocol.spec.McpSchema.CallToolResult;

public final class UnrestrictedShippingDispatcher {

    private final McpSyncClient shippingClient;

    public UnrestrictedShippingDispatcher(McpSyncClient shippingClient) {
        this.shippingClient = shippingClient;
    }

    public CallToolResult invoke(String proposedName, Map<String, Object> proposedArguments) {
        // Wrong: send the proposed name and arguments without a policy check.
        return shippingClient.callTool(new CallToolRequest(proposedName, proposedArguments));
    }
}
```

### Right: Enforce a Narrow Host Contract

This dispatcher accepts only the operation needed by the support conversation. It checks the argument shape and forwards only the approved field. The shipment ID pattern is a contract for this fictional application, not a rule imposed by MCP. The example assumes the caller of `invoke` has already decided whether the current conversation may request shipping lookups at all.

```java
package com.example.shipping;

import java.util.Map;
import java.util.regex.Pattern;

import io.modelcontextprotocol.client.McpSyncClient;
import io.modelcontextprotocol.spec.McpSchema.CallToolRequest;
import io.modelcontextprotocol.spec.McpSchema.CallToolResult;

public final class ReadOnlyShippingDispatcher {

    private static final String TOOL_NAME = "shipment_status";
    private static final Pattern SHIPMENT_ID = Pattern.compile("SHP-[0-9]{4}");

    private final McpSyncClient shippingClient;

    public ReadOnlyShippingDispatcher(McpSyncClient shippingClient) {
        this.shippingClient = shippingClient;
    }

    public CallToolResult invoke(String proposedName, Map<String, Object> proposedArguments) {
        if (!TOOL_NAME.equals(proposedName)) {
            throw new IllegalArgumentException("Tool is not allowed for shipping support");
        }

        if (proposedArguments == null
                || proposedArguments.size() != 1
                || !(proposedArguments.get("shipmentId") instanceof String shipmentId)
                || !SHIPMENT_ID.matcher(shipmentId).matches()) {
            throw new IllegalArgumentException("Expected one shipmentId such as SHP-1042");
        }

        // Dispatch only the approved operation and field.
        return shippingClient.callTool(
                new CallToolRequest(TOOL_NAME, Map.of("shipmentId", shipmentId)));
    }
}
```

The class name describes an application policy, not an enforcement mechanism on the server. The server must still ensure the lookup has no write side effects, verify the caller’s access to the record, and avoid disclosing another account’s data through error messages. Treat returned text as untrusted, too: a shipment note is data, even if it contains a sentence that looks like an instruction.

### Bound Waiting, Discovery, and Retries

Set a deadline for the whole user request, then decide how much of it the tool gets. For example, if your host has a five-second budget, a two-second limit for shipping leaves time for other work; it does not guarantee an answer in five seconds unless the host also enforces the overall deadline. A timeout is a decision to stop waiting, not proof that the remote handler stopped. Avoid unbounded queues in front of a slow connection: under load they make new calls fail after waiting rather than reject promptly.

If `shipment_status` is genuinely read-only, you can consider retrying a transient transport failure within the remaining deadline. Do not retry invalid input or denied access. Do not reuse this policy for a write such as `reroute_shipment`. The server might commit the change and lose the response. After an uncertain outcome, retry a write only if repeating it is safe by contract, for example because it is idempotent or the server deduplicates it, or if an authoritative outcome check confirms that the prior attempt did not and cannot still take effect. JSON-RPC request IDs do not deduplicate business operations.

Cache discovery outside the request hot path. If the server declares support for tool list changes and sends `notifications/tools/list_changed`, treat it as a reason to refresh the catalog and reapply the host’s allowlist. In a fleet restart, avoid having every instance repeat discovery on every user turn while the server is recovering. Record discovery failures separately from invocation failures so you can tell a missing catalog from a failing lookup.

**Key points**
- The host limits what can be requested; shipping enforces access to the record.
- A deadline bounds waiting, not remote execution.
- Cache discovery separately from tool results and keep retries inside the request budget.

## What MCP Is NOT

```mermaid
flowchart LR
    Need["What do you need?"] -->|"Local implementation"| Local["Call Java directly"]
    Need -->|"Discoverable remote capabilities"| Protocol["Use MCP"]
    Need -->|"Permission enforcement"| Policy["Apply host and server policy"]
    Need -->|"Single business outcome"| Dedup["Design business deduplication"]
```

1. **What do you need?** asks which problem justifies an extra boundary.
2. For **Local implementation**, choose **Call Java directly** when the operation and its callers can share the same application and release cycle.
3. For **Discoverable remote capabilities**, choose **Use MCP** when hosts need a common way to find and call tools across processes.
4. For **Permission enforcement**, choose **Apply host and server policy** whether or not the transport is MCP.
5. For **Single business outcome**, choose **Design business deduplication** so repeated delivery does not repeat a sensitive state change.

### Not a Replacement for a Java Call

If only one Spring application needs the shipment lookup, a local method is easier to debug and does not require protocol setup, discovery, or a remote dependency. If shipping already has a REST API, an MCP server can call it rather than replacing it. The useful addition is a discoverable contract for AI hosts, not a new place to duplicate shipping logic.

### Not an Authorization Policy

The handshake tells the peers what protocol operations they can speak. A tool description tells the host what the operation claims to do. Neither establishes that a support agent can read a shipment. Keep identity and authorization checks on a trusted path; a `tenantId` supplied in model-generated arguments is not evidence of tenancy.

### Not a Delivery Guarantee

A transport can fail after the server has accepted a request and before the client gets the result. MCP does not turn that uncertainty into a guarantee that an operation happened once. For a write, use a business operation ID with server-side deduplication or an outcome lookup, or make the unknown outcome explicit and do not retry automatically.

**Key points**
- Use a direct Java call when the remote capability boundary buys you nothing.
- Discovery describes what exists, not who may invoke it.
- Delivery uncertainty must be handled in the business operation, not hidden by retries.

## Putting It All Together

For `SHP-1042`, start with one server, one initialized client, and one allowed tool. Verify initialization separately, then use `tools/list` to check that the server advertises `shipment_status`. Run the direct Java probe to verify invocation without involving a model. Then bring in the model and check that the host exposes only the selected definition and that tool results become inputs to a follow-up model request, not unreviewed application actions.

```mermaid
flowchart LR
    Setup["Initialize and discover"] --> Expose["Expose shipment status"]
    Expose --> Propose["Model proposes lookup"]
    Propose --> Invoke["Host checks and invokes"]
    Invoke -->|"Usable result before host deadline"| Answer["Answer from returned status"]
    Invoke -->|"Denied or unavailable"| Explain["State why status is unknown"]
```

1. **Initialize and discover** establishes the connection’s protocol state and obtains the `shipment_status` definition.
2. **Initialize and discover** feeds **Expose shipment status**. The host selects the one definition the support conversation needs.
3. **Expose shipment status** lets **Model proposes lookup** happen with a known name and input schema. Here the model proposes `SHP-1042` as the argument.
4. **Model proposes lookup** passes the request to **Host checks and invokes**. The host validates the proposal and, if allowed, sends it and waits only until its deadline. Shipping checks access before running the lookup and may still be running it when the host stops waiting.
5. On **Usable result before host deadline**, **Host checks and invokes** leads to **Answer from returned status**. The answer should report that shipping returned `IN_TRANSIT` without stating a delivery date that has not been verified. If that constraint must be guaranteed, render the verified fields directly.
6. On **Denied or unavailable**, **Host checks and invokes** leads to **State why status is unknown**. The message distinguishes a lookup that was not permitted from one that could not be confirmed, without exposing private record details.

Test both outcomes before adding a second tool. Give the host a valid result and verify it uses the returned status. Then give it a tool error and a timed-out call in separate tests. A system that answers correctly on success but guesses on failure is not ready for a shipping console.

When something breaks, look for the first missing boundary. If the tool never appears, inspect initialization, discovery, and host selection. If it appears but never runs, inspect the model proposal and the host policy decision. If the server runs it but the answer is wrong, compare the server result with the fields the host passed back to the model. Each check gives you a smaller problem than “the assistant got shipping wrong.”

**Key points**
- Verify the remote contract without a model before testing the conversation.
- Trace discovery, model proposal, dispatch, and result handling as separate stages.
- A successful lesson ends with a verified status or an honest explanation of why it is unknown.
