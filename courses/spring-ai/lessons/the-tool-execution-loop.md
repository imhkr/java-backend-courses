# The Tool Execution Loop

A customer asks your shipping assistant, “Where is parcel `PKG-2048`, and when does its pickup desk close?” Your Java service has the parcel record and the desk hours. The model does not. If you ask it to answer from the question alone, it can produce a convincing answer with the wrong location or closing time.

You give the model two tools. A tool is an application operation described to the model by a name, a purpose, and the shape of its inputs. The parcel lookup takes a tracking ID and returns a desk code. The desk lookup takes that code and returns today’s closing time.

On the first model call, the model asks your application to look up `PKG-2048`. Your application runs Java code and sends the returned desk code back. The model now has enough information to ask for the desk hours. After your application sends those hours back, the model can write the answer.

The change is easy to miss in a fluent `ChatClient` call: one customer request can produce three model calls and two Java method calls. If you budget, time, or retry that request as though it were one network call, you will get the wrong behavior under load.

**The tool execution loop is the repeated exchange in which a model requests application operations, the application runs them and returns their results, and the model uses those results to request more operations or produce an answer.**

## One Question, Several Turns

A *model turn* is one request to the model and its response. A *tool call* is a structured item in that response: it identifies a requested operation, supplies arguments, and carries a call ID so a later result can be matched to it. Asking the model to use a tool does not transfer your Java method to the model provider. The provider receives its description, not its implementation.

The important distinction is between a turn that returns an answer and a turn that asks for work. A request to `findParcel` is not an answer to the customer. It is an instruction your application can interpret, check, and execute. The next model turn needs the original question, the model’s tool request, and the matching tool result. Just sending the desk code as a new user message loses the link.

```mermaid
flowchart TD
    Q["Customer question"] --> P["Model asks for parcel"]
    P --> R["Java returns desk code"]
    R --> H["Model asks for desk hours"]
    H --> T["Java returns closing time"]
    T --> A["Model writes answer"]
```
1. The Customer question goes to Model asks for parcel. The tracking ID is already in the question, so the model can supply it without asking the customer.
2. Model asks for parcel leads to Java returns desk code. Java reads the record and returns the code rather than making the model infer it.
3. Java returns desk code leads to Model asks for desk hours. The next model turn sees the result and can use the code as an argument.
4. Model asks for desk hours leads to Java returns closing time. Java reads the hours for that desk.
5. Java returns closing time leads to Model writes answer. The model now has both facts and can stop asking for work.

That sequence is one possible path, not an itinerary the framework enforces. If the customer asks, “When does `DESK-7` close?”, the model can request the hours directly. If the customer supplies two desk codes and the provider supports multiple tool calls in a response, the model may request both lookups in one turn. That is a batch of requests from the model; it does not imply Java runs them in parallel.

The loop earns its keep when a decision depends on a result you cannot know in advance. If the only job is to look up one parcel and render a fixed status line, ordinary Java code can do that with fewer network calls and a simpler failure path. A model is useful here when it must interpret varied questions and choose among a small set of useful operations.

**Key points**
- A tool call is a request for work, not a customer-facing answer.
- The call ID links a tool result to the model request that caused it.
- A batch of tool calls in one response is not a guarantee of parallel execution.

## Build the Automatic Loop

Start with the Spring AI OpenAI starter. The following Maven fragment assumes your project already uses Spring Boot 4.2.0 and builds with Java 25. A BOM, or bill of materials, keeps the Spring AI dependencies on the same release; it does not itself add any dependencies.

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
        <artifactId>spring-ai-starter-model-openai</artifactId>
    </dependency>
</dependencies>
```

Configure the provider in `application.yml`. `OPENAI_CHAT_MODEL` must name a model available to your account that supports tool calling. Choosing a tool-capable model matters independently of whether the application can connect to the provider.

```yaml
spring:
  ai:
    openai:
      api-key: "${OPENAI_API_KEY}"
      chat:
        options:
          model: "${OPENAI_CHAT_MODEL}"
```

Keep the operations narrow. This example uses an in-memory fixture so you can run it without a parcel database. The descriptions specify what each operation can return, the parameters name the identifiers they accept, and the result records distinguish a missing record from a successful lookup. In a real service, desk hours would come from a schedule for the desk’s local date, not a constant.

```java
package com.example.shipping;

import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;
import org.springframework.stereotype.Component;

@Component
public class ParcelTools {

    @Tool(description = "Find a parcel by tracking ID and return its pickup desk code.")
    public ParcelLookup findParcel(
            @ToolParam(description = "A parcel tracking ID, such as PKG-2048")
            String trackingId) {
        if (!"PKG-2048".equals(trackingId)) {
            return new ParcelLookup(false, trackingId, null);
        }
        return new ParcelLookup(true, trackingId, "DESK-7");
    }

    @Tool(description = "Find today's closing time and time zone for a pickup desk.")
    public DeskHours findDeskHours(
            @ToolParam(description = "A pickup desk code returned by findParcel")
            String deskCode) {
        if (!"DESK-7".equals(deskCode)) {
            return new DeskHours(false, deskCode, null, null);
        }
        return new DeskHours(true, deskCode, "18:00", "Asia/Kolkata");
    }

    public record ParcelLookup(boolean found, String trackingId, String deskCode) {
    }

    public record DeskHours(boolean found, String deskCode, String closesAt, String zone) {
    }
}
```

`ChatClient` is Spring AI’s fluent interface for preparing a chat request. Give it the tools on this request rather than making them available to every request that uses a shared client. The system message supplies instructions for this task; the user message supplies the question.

```java
package com.example.shipping;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.stereotype.Service;

@Service
public class ParcelAssistant {

    private final ChatClient chatClient;
    private final ParcelTools parcelTools;

    public ParcelAssistant(ChatClient.Builder builder, ParcelTools parcelTools) {
        this.chatClient = builder.build();
        this.parcelTools = parcelTools;
    }

    public String answer(String question) {
        return chatClient.prompt()
                .system("""
                        Answer parcel pickup questions using the provided tools.
                        Use the desk code from the parcel result to look up hours.
                        If a lookup returns found=false, explain what was not found.
                        Do not invent a desk, a time, or a time zone.
                        """)
                .user(question)
                .tools(parcelTools) // Make the annotated methods available for this request.
                .call()
                .content();
    }
}
```

```mermaid
flowchart LR
    S["ParcelAssistant"] --> C["ChatClient"]
    T["ParcelTools"] --> C
    C -->|Run advisor chain| L["ToolCallAdvisor"]
    L -->|Request one model turn| M["Configured chat model"]
    M -->|Return one model response| L
    L -->|Return completed response| R["ChatClient response handling"]
    R -->|Extract content| A["Answer text"]
```
1. ParcelAssistant gives ChatClient the task instructions and customer question.
2. ParcelTools supplies ChatClient with the operations available on this request. Registration does not run either lookup.
3. `.call()` selects synchronous response handling. `.content()` runs the advisor chain, in which ToolCallAdvisor requests one model turn at a time.
4. Configured chat model returns each response to ToolCallAdvisor. The advisor dispatches requested tools and makes follow-up model calls when needed.
5. ToolCallAdvisor returns the completed response through the chain, and `.content()` extracts Answer text for ParcelAssistant.

The fixture supports an answer such as “Parcel `PKG-2048` is at `DESK-7`, which closes today at 18:00 Asia/Kolkata.” That is an example of the facts the model can report, not a promise about its exact wording. The `@Component` annotation registers the tools object with Spring; `.tools(parcelTools)` makes its annotated methods available on this request. One does not substitute for the other.

**Key points**
- The starter connects to the provider; the chosen model must support tool calling.
- Tool descriptions and argument schemas tell the model what it can request.
- Request-scoped registration keeps unrelated tools out of the model’s choices.

## Under the Hood

There are two kinds of work to separate: building the machinery that can make a chat request, and running a particular conversation. In the example, Spring creates the `ParcelTools` and `ParcelAssistant` beans and injects the configured `ChatClient.Builder` during application startup. The assistant builds its reusable `ChatClient` then. No parcel is fetched and no model is called merely because those beans exist.

When `answer` runs, `.tools(parcelTools)` makes the annotated methods available as `ToolCallback` instances. A callback is the application-side object that has a `ToolDefinition` and knows how to invoke the operation. `ToolCallbacks` discovers the annotated methods and creates method-backed callbacks. Each definition includes the name, description, and a JSON Schema: a machine-readable description of the expected argument object. The definitions cross the network; the callbacks stay in the JVM.

`ChatClient` assembles the model input as a `Prompt`, which holds messages and chat options. The OpenAI integration, `OpenAiChatModel`, converts it into the provider request. The request includes the messages and the tool definitions. If the provider returns tool requests, Spring AI represents them as `AssistantMessage.ToolCall` items on an `AssistantMessage`. Each item carries the name, arguments, and ID needed for execution and correlation.

```mermaid
sequenceDiagram
    participant App as App
    participant Client as ChatClient
    participant Advisor as ToolCallAdvisor
    participant Model as OpenAiChatModel
    participant API as Provider
    participant Mgr as ToolCallingManager
    participant Callback as MethodToolCallback
    participant Tool as ParcelTools
    App->>Client: Request answer text with content()
    Client->>Advisor: Run advisor chain with prompt and tool options
    Advisor->>Model: Call model through the chain
    Model->>API: Send messages and tool definitions
    API-->>Model: Request parcel lookup
    Model-->>Advisor: Return ChatResponse with parcel tool call
    Advisor->>Mgr: Execute tool calls from prompt and response
    Mgr->>Callback: Pass parcel tool arguments
    Callback->>Tool: Invoke findParcel
    Tool-->>Callback: Return ParcelLookup
    Callback-->>Mgr: Return serialized parcel result
    Mgr-->>Advisor: Return ToolExecutionResult with updated history
    Advisor->>Model: Call model with updated prompt
    Model->>API: Send history with parcel result
    API-->>Model: Request desk-hours lookup
    Model-->>Advisor: Return ChatResponse with desk-hours tool call
    Advisor->>Mgr: Execute tool calls from prompt and response
    Mgr->>Callback: Pass desk-hours tool arguments
    Callback->>Tool: Invoke findDeskHours
    Tool-->>Callback: Return DeskHours
    Callback-->>Mgr: Return serialized desk-hours result
    Mgr-->>Advisor: Return ToolExecutionResult with updated history
    Advisor->>Model: Call model with updated prompt
    Model->>API: Send history with both tool results
    API-->>Model: Return answer with no further tool calls
    Model-->>Advisor: Return ChatResponse with answer
    Advisor-->>Client: Return completed response through the chain
    Client-->>App: Return extracted answer text
```
1. App calls `.content()`, which runs the ChatClient advisor chain with the prompt and tool options. ToolCallAdvisor calls OpenAiChatModel through the chain for one turn.
2. OpenAiChatModel sends messages and tool definitions to Provider. Provider requests the parcel lookup, and OpenAiChatModel decodes that request into a `ChatResponse` containing an assistant tool call and returns it to ToolCallAdvisor.
3. ToolCallAdvisor passes the current `Prompt` and `ChatResponse` to ToolCallingManager. The manager resolves the callback by name. MethodToolCallback decodes the arguments, invokes `findParcel`, and serializes the returned `ParcelLookup`.
4. ToolCallingManager returns a `ToolExecutionResult` to ToolCallAdvisor. Its history includes the assistant’s tool request and a tool response matched to the same call ID.
5. ToolCallAdvisor calls OpenAiChatModel with the updated prompt. OpenAiChatModel sends the history with the parcel result to Provider, which can use the desk code for a new tool call with its own ID.
6. OpenAiChatModel returns that tool call to ToolCallAdvisor. The advisor passes the current prompt and response to ToolCallingManager, which resolves the desk-hours callback. The callback invokes `findDeskHours` and serializes the returned `DeskHours`.
7. ToolCallingManager returns updated history to ToolCallAdvisor, preserving both exchanges and matching the second result to the second call ID.
8. ToolCallAdvisor calls OpenAiChatModel again. OpenAiChatModel sends both results in the history, and Provider returns answer text without further tool calls in this example.
9. OpenAiChatModel returns the response to ToolCallAdvisor, which returns it through the chain. ChatClient extracts the answer text for App without returning each intermediate request separately.

The execution boundary is `ToolCallingManager.executeToolCalls(Prompt, ChatResponse)`. Its default implementation, `DefaultToolCallingManager`, resolves the requested callbacks and calls them. For an annotated Java method, `MethodToolCallback` handles argument conversion, method invocation, and conversion of the return value. The manager builds a `ToolResponseMessage` containing the results and gives the caller a `ToolExecutionResult` with the updated conversation history. That history matters even when there are several tool calls in one response: each result belongs to a specific call, not just to a tool name.

In the automatic `ChatClient` path, `ToolCallAdvisor` consumes that result. For the example tools, it uses the updated history to make a follow-up model call so the model can interpret the results. If the execution result indicates return-direct, the advisor returns the tool output without another model turn. That is not how the two dependent lookups here work.

The automatic path here is synchronous: `.call()` returns a response spec, and `.content()` triggers the work. The caller waits in `.content()` through model requests and local tool execution. Method callbacks on this path are ordinarily invoked on the calling thread; receiving multiple calls in a model response does not cause the default manager to start a worker for each one. If a tool makes a blocking database call, the caller waits for that too. Other customer requests can still execute concurrently, so the singleton `ParcelTools` bean must not keep mutable per-request state in fields.

### See It Yourself

Run `answer("Where is PKG-2048, and when does its pickup desk close?")` with breakpoints at `OpenAiChatModel.call`, `DefaultToolCallingManager.executeToolCalls`, and `MethodToolCallback.call`. Inspect the `ChatResponse` at the manager breakpoint: note the tool name, arguments, and call ID. Step out and inspect the `ToolExecutionResult` to find the matching response and the previous messages. If the model takes the path shown, you will see the manager entered for `findParcel` and then for `findDeskHours`. Use the callback breakpoints to verify execution rather than assuming the model chose that path.

**Key points**
- Spring builds beans at startup; tool selection, invocation, and history updates happen per request.
- Definitions go to the provider; callbacks run in your JVM.
- `ToolExecutionResult` supplies the message history needed for the next turn.
- A synchronous caller waits for both model calls and tool calls.

## Take Control of the Budget

Suppose the desk system returns `found=false` and the model keeps asking for variations of the same desk code. Even though each individual call is valid, the customer is waiting and the application is spending money on more turns. If you need an application-owned stop condition, call `ChatModel` directly, outside the `ChatClient` advisor chain. Your code then decides whether to dispatch each batch and whether to make another model call.

A common mistake is to count completed `ChatClient` operations while leaving `ToolCallAdvisor` in charge. This method makes one synchronous client operation, but the advisor can make several model turns before it returns.

```java
package com.example.shipping;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.model.ChatResponse;

public class UnboundedParcelAttempt {

    private final ChatClient chatClient;
    private final ParcelTools parcelTools;

    public UnboundedParcelAttempt(ChatClient.Builder builder, ParcelTools parcelTools) {
        this.chatClient = builder.build();
        this.parcelTools = parcelTools;
    }

    public ChatResponse answerWithinOneTurn(String question) {
        return chatClient.prompt()
                .user(question)
                .tools(parcelTools)
                .call()
                .chatResponse();
    }
}
```

The next implementation is an alternative to `ParcelAssistant`, not an extra layer around it. It uses two count limits: at most three logical model turns and at most two requested tool calls dispatched. Counting a batch before executing it prevents a response with several calls from overrunning the tool budget. It also refuses to start tools on the final turn because no model turn would remain to use their results.

```java
package com.example.shipping;

import java.util.List;

import org.springframework.ai.chat.messages.SystemMessage;
import org.springframework.ai.chat.messages.UserMessage;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.ai.model.tool.ToolCallingChatOptions;
import org.springframework.ai.model.tool.ToolCallingManager;
import org.springframework.ai.support.ToolCallbacks;
import org.springframework.stereotype.Service;

@Service
public class BoundedParcelAssistant {

    private static final int MAX_MODEL_TURNS = 3;
    private static final int MAX_TOOL_CALLS = 2;
    private static final String FALLBACK =
            "I couldn't verify the parcel details in this request.";

    private final ChatModel chatModel;
    private final ToolCallingManager toolCallingManager;
    private final ParcelTools parcelTools;

    public BoundedParcelAssistant(
            ChatModel chatModel,
            ToolCallingManager toolCallingManager,
            ParcelTools parcelTools) {
        this.chatModel = chatModel;
        this.toolCallingManager = toolCallingManager;
        this.parcelTools = parcelTools;
    }

    public String answer(String question) {
        var options = ToolCallingChatOptions.builder()
                .toolCallbacks(ToolCallbacks.from(parcelTools))
                .build();

        var prompt = new Prompt(
                List.of(
                        new SystemMessage("""
                                Use the available lookups for parcel pickup questions.
                                Use the parcel's desk code to look up its closing time.
                                Report missing records and do not invent details.
                                """),
                        new UserMessage(question)),
                options);

        int remainingToolCalls = MAX_TOOL_CALLS;

        for (int turn = 1; turn <= MAX_MODEL_TURNS; turn++) {
            var response = chatModel.call(prompt);
            var generation = response.getResult();
            if (generation == null) {
                return FALLBACK;
            }

            var message = generation.getOutput();
            if (message.getToolCalls().isEmpty()) {
                var text = message.getText();
                return text == null || text.isBlank() ? FALLBACK : text;
            }

            int batchSize = message.getToolCalls().size();
            if (turn == MAX_MODEL_TURNS || batchSize > remainingToolCalls) {
                return FALLBACK; // Do not execute a partial or unusable batch.
            }

            remainingToolCalls -= batchSize;
            var execution = toolCallingManager.executeToolCalls(prompt, response);
            prompt = new Prompt(execution.conversationHistory(), options);
        }

        return FALLBACK;
    }
}
```

This version assumes one generated answer candidate per model turn and only uses tools whose results go back to the model. It tests the selected candidate, distinguishes a missing or empty answer from success, and carries forward both the history and the original options. The count-limit fallback does not catch provider exceptions. Tool failures are handled according to the manager’s exception processor and can become tool responses instead of propagating to the application. Configure that behavior explicitly; neither a provider outage nor a failed lookup should be mislabeled as a missing record.

```mermaid
flowchart TD
    M["Call ChatModel directly"] --> G{"Candidate present?"}
    G -->|No| F["Return fallback"]
    G -->|Yes| C{"Tool calls present?"}
    C -->|No| A["Return text or fallback"]
    C -->|Yes| B{"Batch fits and a turn remains?"}
    B -->|No| F
    B -->|Yes| E["Execute batch"]
    E --> H["Carry full history and same options"]
    H --> M
```
1. Call ChatModel directly obtains one logical response. If there is no candidate, return the fallback; otherwise check for tool calls.
2. If there are no tool calls, return nonblank answer text or the fallback.
3. If there are tool calls, check that the whole batch fits the remaining tool budget and that a follow-up model turn is available.
4. If either check fails, return the fallback without dispatching any tool in the batch.
5. If both checks pass, execute the batch and collect the results.
6. Build the next prompt with the full history and the same options, retaining the question, assistant requests, matched tool responses, and tool callbacks.
7. Call ChatModel directly again, outside the ChatClient advisor chain.

A count limit is not a deadline. A deadline is the latest time at which the whole request should finish. Three logical turns can take longer than the HTTP request allows, and a provider retry can turn one logical turn into multiple network attempts. Give the request an end-to-end deadline, check the remaining time before starting more work, and set timeouts on the model client and downstream operations. Checking the clock between calls cannot interrupt an operation already blocked on I/O.

History has a cost as well. If a tool returns a full parcel record with labels, scans, and routing notes, that payload goes back on the next turn and may be sent again on later turns. Model providers process text in units called tokens, so repeated history can increase input tokens as well as response time. Return the desk code, not the entire parcel record. Track model turns, tool calls, tool duration, result size, and the reason the request stopped. These measurements distinguish a slow lookup from a loop that keeps asking for more work.

**Key points**
- A counter outside an automatic loop does not count its internal turns.
- In an application-owned loop, preserve the full history and enforce limits before dispatch.
- A turn limit, a tool-call limit, and a deadline protect against different failures.
- Small tool results reduce repeated data transfer and model input.

## What the Tool Execution Loop Is NOT

```mermaid
flowchart TD
    R["Model requests an operation"] --> A["Application checks permission"]
    A -->|Denied| D{"End request?"}
    D -->|Yes| S["Stop without running the operation"]
    D -->|No| N["Build safe denial result without running the operation"]
    N --> T["Send matched result"]
    A -->|Allowed| O["Run the operation"]
    O --> T
    T --> M["Model decides next turn"]
```
1. Model requests an operation sends the proposed name and arguments to Application checks permission. A valid argument shape does not grant access to the referenced record.
2. If permission is denied, do not run the operation. Either end the request or send a safe denial result back to the model with the original call ID.
3. If Application checks permission returns Allowed, Run the operation does the work within the verified caller’s scope.
4. Run the operation leads to Send matched result. The result goes back with the call ID so the model receives it as the outcome of that request.
5. Send matched result leads to Model decides next turn. The model can ask for more work or write an answer; it does not decide whether a future operation is authorized.

### Not an Authorization Check

The model can choose `findParcel` and supply `PKG-2048`. It cannot establish that the signed-in customer owns that parcel. Hiding the tracking ID format in a prompt does not enforce access, either. In a real service, look up the parcel within the verified caller’s scope, using identity supplied by the application and not by the model. A lookup scoped to the account can return the same outcome for “missing” and “not visible” when revealing the difference would expose another customer’s record. The fixture has no accounts and is not an authorization design.

### Not a Transaction or a Retry Policy

The model turn and a Java tool call do not share an all-or-nothing database transaction. A tool can commit a change, then the next model request can fail. Retrying the whole loop may run the side effect again. A side effect is a change outside the conversation, such as sending a message or rescheduling pickup. For a write operation that can be retried, use an application-owned operation key and durable duplicate protection. A model-generated call ID matches a response within the conversation; it is not a stable key for a business operation across attempts. Avoid holding a database transaction open while waiting for the model.

### Not a Persistent Workflow

The history handed around in the example lets one in-flight request continue. It is not a stored checkpoint you can resume after a process restart. If pickup changes require a customer confirmation that may arrive tomorrow, store the pending action and its state in your application. Do not hold a thread, connection, or model request open waiting for approval. The loop can help interpret a question or assemble a proposal; use explicit application state for work that must survive the request.

**Key points**
- Your application authorizes tool operations; model choice is not permission.
- A retry can repeat a committed side effect unless the application prevents duplicates.
- Conversation history for one request is not durable workflow state.

## Putting It All Together

Choose who owns the loop based on what your service must guarantee. If the customer asks for a fixed lookup and the answer has a predictable shape, skip the model. If you need the model to choose among read-only operations and can accept automatic execution by `ToolCallAdvisor`, the `ChatClient` version keeps the request code small. If the application must decide whether another turn or batch may run, use the bounded version that calls `ChatModel` directly and dispatches tool calls itself. Neither option removes the need for downstream timeouts or authorization.

```mermaid
flowchart TD
    Q["Incoming parcel question"] --> D["Need model judgment"]
    D -->|No| J["Use Java lookup"]
    D -->|Yes| B["Need per-turn control"]
    B -->|No| A["Use ChatClient with ToolCallAdvisor"]
    B -->|Yes| L["Use application-owned loop with ChatModel"]
    A --> V["Verify results and failures"]
    L --> V
```
1. Incoming parcel question goes to Need model judgment. Decide whether interpreting the question or selecting an operation is actually uncertain.
2. If Need model judgment is No, Use Java lookup returns the known data without introducing a model round trip.
3. If Need model judgment is Yes, Need per-turn control asks whether the application needs to stop or inspect work between model responses.
4. If Need per-turn control is No, use `ChatClient` and let `ToolCallAdvisor` handle tool dispatch and follow-up turns.
5. If Need per-turn control is Yes, call `ChatModel` directly and decide in application code whether to dispatch or stop.
6. For the automatic loop, observe which tools really ran, what was returned, and how long the request took.
7. For the application-owned loop, also verify that an oversized batch or a final-turn tool request runs no tools.

Test the Java operations separately from the model. The parcel fixture should return `DESK-7` for `PKG-2048` and `found=false` for an unknown tracking ID. For the bounded loop, use scripted model responses to test the two-lookups-then-answer path and a response that requests a third lookup. The first test should verify that the follow-up prompt preserves the earlier request and result and their matching IDs. The second should verify that the third lookup is never dispatched. A live provider run then answers a different question: does the chosen model actually use these descriptions and results to answer a real customer question? Check the facts, not the exact sentence it writes.

The practical design test is whether you can explain each transition without saying “the model handled it.” You should know who requested the operation, who authorized it, where it ran, which result went back, and what stopped the exchange. If you can answer those questions, you can diagnose a slow or incorrect reply without guessing which turn went wrong.

**Key points**
- Use ordinary Java for fixed lookups and a model only where it earns the extra turns.
- Test loop limits with scripted responses and tool selection with the actual provider.
- Make the executed operations and the reason for stopping observable.
