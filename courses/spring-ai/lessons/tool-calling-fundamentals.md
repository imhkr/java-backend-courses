# Tool Calling Fundamentals

A customer asks your support assistant, “Where is order 1842?” The model can write a convincing reply, but it cannot know whether the order shipped. That fact lives in your order system, and the application has not given the model a way to ask for it.

You could add a fresh order record to every request. That works on a page already scoped to one order. On a general support page, though, most questions do not need a lookup, and the customer may not name an order until halfway through the conversation.

Instead, you give the model a description of a lookup it can request. The description includes the lookup’s name, its purpose, and the input it expects. If the model requests it with `1842`, your Java application checks the request and runs the lookup. The model then gets the result and can explain it to the customer.

The distinction matters when the lookup fails. If the order system is unavailable, the model does not get a shipping status just because it asked for one. Your application decides whether to return a failure result or stop the request. The model never gets a database connection or a Java object it can call on its own.

**Tool calling is a protocol in which a model requests a named operation with structured arguments, the application decides whether and how to run it, and the result can inform the model’s reply.**

## The Contract Between the Model and Java

A **tool** is an operation your application makes available for a model to request, such as `lookup_order_status`. Its **tool definition** is the part the model sees: a name, a description, and an input schema. An **input schema** describes the arguments as data, including their field names and types. The Java method that implements the operation stays in your application.

A **tool call** is a request from the model to run one of those operations. It carries the tool’s name and arguments, along with an identifier that lets the application associate the result with that particular request. A **tool result** is the data the application sends back after handling the call. These are distinct from the final answer, which is the prose the model writes for the customer.

```mermaid
flowchart LR
    App["Application"] -->|Question and tool definition| Model["Model"]
    Model -->|Tool call| App
    App -->|Checked order ID| Orders["Order lookup"]
    Orders -->|Order status| App
    App -->|Tool result| Model
    Model -->|Final reply| App
```

1. **Application** sends **Model** the customer’s question and the tool definition so the model knows what operation it can request.
2. **Model** sends **Application** a tool call if it decides a lookup is needed. The call requests work; it does not perform it.
3. **Application** checks the order ID before passing it to **Order lookup**, which owns access to order data.
4. **Order lookup** returns an order status to **Application**. This is where the shipping fact comes from.
5. **Application** packages the status as a tool result and sends it to **Model**, tied to the original call.
6. **Model** writes the final reply and returns it to **Application**. The application can now show the answer to the customer.

The model can also answer without requesting a tool. “What does ‘shipped’ mean?” usually needs an explanation, not an order lookup. “Has order 1842 shipped?” needs a fact the model does not have. A good description helps the model tell those questions apart. It does not guarantee the model will choose correctly.

The schema and the description do different jobs. A schema can describe `orderId` as a string. A description can say it should be the number supplied by the customer, not a number inferred from the conversation. Neither proves the order belongs to the customer. That decision must use identity and order data your application trusts.

Tool calling is a good fit when the conversation determines whether an operation is needed or which inputs it needs. If every request starts on the details page for order `1842` and must show the current status, fetch that status directly. You already know the operation and the input; asking the model to choose adds a failure point without giving it a useful decision.

**Key points**
- The definition advertises an operation; the call requests it; the result reports what happened.
- The model can request work but cannot execute your Java method itself.
- Use a tool when the conversation determines whether to look up a fact.

## Give ChatClient One Read-Only Tool

Build the smallest useful example: an order lookup backed by one fictional record. The public identifier is a four-digit string, so the tool accepts `"1842"`, not a database key. The result has two fields: `outcome` tells the model whether the lookup succeeded, and `shipmentStatus` contains a shipping status only on success.

For a Maven project already configured to use Spring Boot `4.2.0` and Java `25`, add these fragments under the project’s `<project>` element. A **BOM**, or bill of materials, supplies consistent dependency versions. Import the Spring AI BOM and let it select the version of the OpenAI model starter.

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

In `src/main/resources/application.yml`, resolve the API key from an environment variable. It belongs to the connection between your application and the model provider, not in the prompt or tool arguments.

```yaml
spring:
  ai:
    openai:
      api-key: ${OPENAI_API_KEY}
```

The Spring AI `@Tool` annotation marks the method you want to expose. `@ToolParam` adds a description to its input. The Java parameter is also checked inside the method: a model-supplied value is untrusted even if it looks like a valid argument. Compile with Java’s `-parameters` option enabled so that reflection can expose the name `orderId` rather than a compiler-generated name. Spring Boot’s Maven parent enables parameter metadata.

```java
package com.example.support;

import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;
import org.springframework.stereotype.Component;

@Component
public class DemoOrderStatusTools {

    @Tool(
            name = "lookup_order_status",
            description = "Look up shipment status for a specific order. "
                    + "Use only an order ID explicitly supplied by the customer."
    )
    public LookupResult lookupOrderStatus(
            @ToolParam(description = "The customer's four-digit order ID as text.")
            String orderId) {
        if (orderId == null || !orderId.matches("[0-9]{4}")) {
            return new LookupResult("INVALID_ORDER_ID", null); // Check at execution.
        }

        if (!"1842".equals(orderId)) {
            return new LookupResult("NOT_FOUND", null);
        }

        return new LookupResult("FOUND", "SHIPPED");
    }

    public record LookupResult(String outcome, String shipmentStatus) {
    }
}
```

A **bean** is an object managed by Spring. `@Component` makes this class eligible to become a bean; it does not give the model access to the method. The application exposes the object when it attaches it to a `ChatClient` request. `ChatClient` is Spring AI’s fluent interface for building a request to a chat model and reading the response.

```mermaid
flowchart LR
    Service["SupportAssistant"] -->|Adds rules and question| Request["ChatClient request"]
    Tool["DemoOrderStatusTools"] -->|Attaches with tools| Request
    Request -->|Sends question and definition| Model["Model"]
    Model -->|Returns final response| Request
    Request -->|Returns text through content| Service
```

1. **SupportAssistant** puts the model instructions and the customer’s question into **ChatClient request**. They serve different roles: the instructions set the task, and the question supplies the customer’s input.
2. **DemoOrderStatusTools** is attached to **ChatClient request** through `.tools(orderStatusTools)`. That is what makes its annotated method available for this request.
3. **ChatClient request** sends **Model** the conversation and the tool definition, not a Java object or executable code.
4. **Model** returns an answer to **SupportAssistant** after any requested lookup is handled. The service reads its text rather than handling the tool call itself.

Use constructor injection to supply the configured `ChatClient.Builder` and the lookup bean. The instructions tell the model how to treat the lookup outcome. They help it write an accurate answer, but they do not enforce what the Java method can access.

```java
package com.example.support;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.stereotype.Service;

@Service
public class SupportAssistant {

    private final ChatClient chatClient;
    private final DemoOrderStatusTools orderStatusTools;

    public SupportAssistant(
            ChatClient.Builder chatClientBuilder,
            DemoOrderStatusTools orderStatusTools) {
        this.chatClient = chatClientBuilder.build();
        this.orderStatusTools = orderStatusTools;
    }

    public String answer(String question) {
        return chatClient.prompt()
                .system("""
                        Answer questions about order shipments.
                        Ask for the order ID if the customer did not supply one.
                        Report a shipment status only if the lookup outcome is FOUND.
                        If the lookup fails, say you could not confirm the status.
                        """)
                .user(question)
                .tools(orderStatusTools) // Expose this tool for this request.
                .call()
                .content();
    }
}
```

Run it as a short command-line application. Put each public type in its own `.java` file in the package shown. Keep this entry point for the exercise: its startup hook makes one model request every time the application starts.

```java
package com.example.support;

import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class SupportApplication {

    public static void main(String[] args) {
        SpringApplication.run(SupportApplication.class, args);
    }

    @Bean
    CommandLineRunner showOrderLookup(SupportAssistant assistant) {
        return args -> System.out.println(
                assistant.answer("Has order 1842 shipped?"));
    }
}
```

If the model requests the lookup with `{"orderId":"1842"}`, the Java result has `outcome` equal to `FOUND` and `shipmentStatus` equal to `SHIPPED`. Those values are deterministic for that input. The model’s phrasing is not: “Order 1842 has shipped” is a possible answer, not an output string to assert against. Try `9999` to exercise `NOT_FOUND`, and ask “What does shipped mean?” to see whether the model answers without a call.

**Key points**
- `@Tool` describes a method; `.tools(...)` makes it available on a request.
- The tool returns a small result with an explicit outcome, not a customer-facing sentence.
- Keep model instructions about wording separate from Java checks on inputs and access.

## Under the Hood

There are two different things to track: the **local callback**, which binds a tool definition to Java code, and the **remote conversation**, which carries descriptions, arguments, and results as data. Spring AI’s `ToolCallback` interface represents that local binding. `MethodToolCallback` is the implementation for an annotated Java method. The model sees the definition, not the callback object.

At startup, Spring Boot configures the OpenAI chat model and supplies a `ChatClient.Builder`. Spring creates the `DemoOrderStatusTools` bean and injects it into `SupportAssistant`. The constructor builds a client but does not call the provider or look up an order. Because the example uses `.tools(...)` inside `answer`, the annotated methods for that object are turned into callbacks when the request is assembled, not when Spring discovers the component. The demo first reaches that code when the startup runner invokes `answer`.

```mermaid
sequenceDiagram
    participant A as App
    participant C as Client
    participant M as Model
    participant G as Manager
    participant T as Tool
    A->>C: Add question and tool object
    C->>M: Send prompt and definition
    M-->>C: Return lookup call
    C->>G: Hand call from tool advisor
    G->>T: Invoke callback with arguments
    T-->>G: Return lookup result
    G-->>C: Return execution result with updated conversation
    C->>M: Send updated conversation
    M-->>C: Return final answer
    C-->>A: Return answer text
```

1. **App** gives **Client** the question and tool object. The client prepares the tool definition and keeps the callback on the Java side.
2. **Client** sends the prompt and definition to **Model** through the configured model adapter so the model can consider the lookup.
3. **Model** returns a lookup call to **Client**. It contains the requested name, arguments, and call identifier, rather than a shipping answer.
4. **Client** reaches **Manager** through the auto-registered `ToolCallingAdvisor` in its advisor chain. Manager coordinates execution of the calls returned in the response.
5. **Manager** resolves the requested name to a **MethodToolCallback** and passes it the JSON arguments. The callback binds them to Java parameters and invokes **Tool**.
6. **Tool** returns the Java lookup result to **MethodToolCallback**, which converts it to content and returns that content to **Manager**.
7. **Manager** puts the converted content in a `ToolResponseMessage` with the original call ID and returns a `ToolExecutionResult` containing the updated conversation history to the `ToolCallingAdvisor`.
8. **Client** sends the updated conversation to **Model** through the adapter. It includes the call and its result, not just the original question again.
9. **Model** uses that result to produce the final answer in this example. It could instead request another call; that is a new decision, not something the lookup method controls.
10. **Client** returns the answer text to **App** through `.content()`.

### From an Annotation to a Provider Request

When you call `.tools(orderStatusTools)`, Spring AI uses `ToolCallbacks.from(...)` to obtain callbacks from the supplied object. A method callback holds the target object and the reflected `Method`, alongside the definition. The definition contains the tool name, description, and JSON Schema for the input. **JSON Schema** is a way to describe the expected shape of JSON data. Here, it describes an object with an `orderId` field whose value is a string. It does not run the Java regular expression or inspect the order system.

When you request `.call().content()`, `ChatClient` uses the configured `ChatModel` to get a response. In this example the implementation is `OpenAiChatModel`. It translates the prompt and tool definitions into the provider’s request format. The provider does not receive the reflected `Method`, the bean, or the list of records the application can read. The model only has enough information to ask for an operation.

### From Arguments Back to Java

Spring AI represents the model’s tool request as an `AssistantMessage.ToolCall`. The arguments are JSON text. `ChatClient`'s auto-registered `ToolCallingAdvisor` hands the call to a `ToolCallingManager`. `DefaultToolCallingManager` finds the callback by the requested name among the tools available to the model request. It does not treat a name from the model as a Java method name to look up on arbitrary beans.

`MethodToolCallback.call(...)` takes the model’s input, parses the JSON object, and maps input fields to the method’s parameters. It then invokes the method on the supplied object. A bad argument can fail during conversion, before any line in `lookupOrderStatus` runs. A string that binds successfully can still fail the method’s own check. This is why a schema, argument conversion, and business validation are three different checkpoints.

The callback converts the Java return value to content for the model. Spring AI uses `ToolResponseMessage` to carry tool responses, each tied to its call identifier. The adapter includes the assistant’s call and the tool response in the conversation it sends back to the provider. Keeping both messages matters when more than one call uses the same tool name: `lookup_order_status` identifies the operation, while the call identifier identifies which invocation the result answers.

The example is **synchronous**: `answer` does not return until it has the result or fails. The model requests cross the network, but the callback invokes the Java method locally on the synchronous call path. Adding `@Tool` does not schedule the method on a separate worker or create a transaction around the model request. In a server, a slow tool therefore extends the time the application spends handling that request, even when the lookup itself makes no model calls.

### See It Yourself

Set a breakpoint on the first line of `DemoOrderStatusTools.lookupOrderStatus` and run `SupportApplication`. When the model chooses the tool, inspect `orderId` and the stack frames for `MethodToolCallback.call(...)` and `DefaultToolCallingManager.executeToolCalls(...)`. Step out of the method to see the result leave the tool. The breakpoint is reached after the first provider response, not when the Spring bean is constructed. Ask the meaning of “shipped” on a second run and compare what happens if the model returns text directly.

**Key points**
- Spring builds the objects at startup; this example assembles callbacks when it builds a request.
- The provider gets a definition; the callback, reflected method, and target object stay local.
- Input conversion can fail before your method runs; validation still matters after conversion.
- A call identifier links the tool response to the invocation, not merely to the tool name.

## Make Failure Boring

A tool call turns one model exchange into a request with more work to do. In the example, the provider first decides to request a lookup, then sees the result in a later exchange. If the lookup talks to an order service, that service adds another network wait. Count latency from the customer’s question to the final reply, not just from entry to exit of the Java method.

Under load, a slow order service can occupy its connection pool while requests are still waiting for a model reply. Give the lookup a deadline short enough to leave time for the final provider exchange. Treat a temporary failure as different from an absent order. If time runs out, “I couldn’t confirm the status” is more useful than a confident answer based on a failure mislabeled as `NOT_FOUND`.

```mermaid
flowchart TD
    Call["Order lookup request"] --> Input{"Valid order ID?"}
    Input -->|No| Invalid["INVALID_ORDER_ID"]
    Input -->|Yes| Scoped["Account-scoped lookup"]
    Scoped -->|Matching order| Found["FOUND"]
    Scoped -->|No visible order| Missing["NOT_FOUND"]
    Scoped -->|Timeout or outage| Unavailable["UNAVAILABLE"]
```

1. **Order lookup request** enters your Java code. It contains input from the model, not a trusted command.
2. **Valid order ID?** checks the public identifier’s format. A **No** produces **INVALID_ORDER_ID** without contacting the order system.
3. A **Yes** leads to **Account-scoped lookup**. Use the authenticated account selected by the application, not a customer identity named by the model.
4. **Account-scoped lookup** returns **FOUND** for a matching order and includes the shipment status needed to answer the question.
5. **Account-scoped lookup** returns **NOT_FOUND** when there is no order visible to that account. This result does not tell the customer whether another account owns the same ID.
6. **Account-scoped lookup** returns **UNAVAILABLE** for a timeout or outage that the application chooses to handle as a tool result. The model can explain the failure without claiming the order does not exist.

The key access check belongs at the lookup, not in the prompt. Here is the wrong way to add it: expose the account ID as a second tool parameter and trust the model to select it. The in-memory map makes the bug visible without using a real order system.

```java
package com.example.support;

import java.util.Map;

import org.springframework.ai.tool.annotation.Tool;

public class UnsafeOrderStatusTools {

    private final Map<String, String> statusesByAccountAndOrder = Map.of(
            "acct-17:1842", "SHIPPED",
            "acct-99:7710", "PROCESSING");

    @Tool(description = "Look up shipment status by account and order.")
    public String lookupOrderStatus(String accountId, String orderId) {
        return statusesByAccountAndOrder.getOrDefault(
                accountId + ":" + orderId, "NOT_FOUND"); // Wrong: the model selects the account.
    }
}
```

Instead, have authenticated application code construct a tool for that request and supply the verified account through its constructor. Only the order ID is exposed as a method argument. This class is intentionally not a component: creating it with request-specific identity avoids putting mutable customer state on a singleton bean shared by requests.

```java
package com.example.support;

import java.util.Map;
import java.util.Objects;

import org.springframework.ai.tool.annotation.Tool;
import org.springframework.ai.tool.annotation.ToolParam;

public class AccountOrderStatusTools {

    private final String authenticatedAccountId;
    private final Map<String, String> statusesByAccountAndOrder;

    public AccountOrderStatusTools(
            String authenticatedAccountId,
            Map<String, String> statusesByAccountAndOrder) {
        this.authenticatedAccountId = Objects.requireNonNull(authenticatedAccountId);
        this.statusesByAccountAndOrder = Objects.requireNonNull(statusesByAccountAndOrder);
    }

    @Tool(
            name = "lookup_order_status",
            description = "Look up shipment status for an order supplied by the customer."
    )
    public DemoOrderStatusTools.LookupResult lookupOrderStatus(
            @ToolParam(description = "The customer's four-digit order ID as text.")
            String orderId) {
        if (orderId == null || !orderId.matches("[0-9]{4}")) {
            return new DemoOrderStatusTools.LookupResult("INVALID_ORDER_ID", null);
        }

        String status = statusesByAccountAndOrder.get(
                authenticatedAccountId + ":" + orderId); // Scope the read in Java.

        return status == null
                ? new DemoOrderStatusTools.LookupResult("NOT_FOUND", null)
                : new DemoOrderStatusTools.LookupResult("FOUND", status);
    }
}
```

When you replace the demo tool, pass the request’s `AccountOrderStatusTools` instance to `.tools(...)` instead of attaching both. The constructor argument must come from your server’s authenticated request, never from the question, an unchecked request field, or a value the model returned. With the same example data, `acct-17` gets `FOUND` for `1842` and `NOT_FOUND` for `7710`, even if the model asks for the second order. This sample implements access scoping, not a remote client; there is no timeout path in the map.

Keep the result small. An order entity may contain a shipping address, payment metadata, and internal notes. The model needs none of those to say “shipped.” A bounded result limits what leaves the application and gives the model less unrelated text to interpret. For the same reason, measure tool name, outcome, and latency by default rather than logging raw arguments and responses.

**Key points**
- Budget time for the full request, including the model exchange after lookup.
- Check access using application-supplied identity, never a model-supplied account.
- Distinguish an unavailable order system from an order the customer cannot see.
- Return only the facts required to answer the question.

## What Tool Calling Is NOT

The easiest way to design the wrong tool is to give the model a responsibility that belongs elsewhere. Use these three tests to decide what goes in the model request, what stays in Java, and when to leave the model out of the decision.

```mermaid
flowchart LR
    Need["Request requirement"] -->|Need a fixed answer shape| Shape["Structured output"]
    Need -->|Always need the same lookup| Direct["Direct Java call"]
    Need -->|Need to decide who may act| Access["Application authorization"]
    Need -->|Conversation decides lookup| Tool["Tool calling"]
```

1. **Request requirement** is the behavior you need from the application. Start there rather than choosing an annotation first.
2. **Need a fixed answer shape** leads to **Structured output**, which gives the model’s answer a defined format for another program to read.
3. **Always need the same lookup** leads to **Direct Java call**. Execute the known operation with the context the application already has.
4. **Need to decide who may act** leads to **Application authorization**. Your code checks a trusted identity against a policy before reading or changing data.
5. **Conversation decides lookup** leads to **Tool calling**. The model can request the lookup when the question calls for it, while the application still controls execution.

### Not Structured Output

**Structured output** is an answer returned in a machine-readable shape, such as a JSON object with `orderId` and `summary` fields. That tells the model how to express the answer, not where the facts should come from. A model can fill both fields correctly or incorrectly without looking anything up. Tool calling asks Java to retrieve a fact. You can combine the two when a service needs to retrieve an order status and then return a machine-readable answer.

### Not a Replacement for a Direct Call

If the application already knows it must show order `1842`, call the order service in Java and render the status. If you also want help phrasing the reply, give the model the fetched status as input. Tool calling earns its extra model exchange when the decision to look up the order belongs to the conversation. It does not improve a decision your application has already made.

### Not Authorization or Approval

**Authorization** decides whether the current customer may perform an operation on a particular resource. **Approval** is a separate decision by a person to allow a proposed action to proceed. A tool call is neither. Even with the correct account and order ID, a request to cancel an order does not prove the customer confirmed the cancellation. Keep the first tool read-only; changing order state calls for a separate design that checks permission and represents confirmation explicitly.

**Key points**
- Structured output controls the shape of an answer, not the source of its facts.
- Call Java directly when both the operation and its input are already known.
- A requested action is not permission to execute it or evidence of approval.

## Putting It All Together

Start with a question that cannot be answered reliably from the conversation: “Has order 1842 shipped?” Add one named, read-only operation that answers it. Give the model a description that distinguishes this lookup from a general shipping question. Keep the input to one public order ID and return an explicit outcome.

```mermaid
flowchart LR
    Ask["Customer question"] --> Choice{"Model requests lookup?"}
    Choice -->|No| Text["Explanation or clarification"]
    Choice -->|Yes| Read["Java validates and reads"]
    Read -->|Lookup outcome| Result["Tool result"]
    Result --> Reply["Reply based on result"]
```

1. **Customer question** enters the model request along with the lookup definition.
2. **Model requests lookup?** represents the model’s choice to ask for the operation or respond without it.
3. On **No**, **Explanation or clarification** can explain a term or ask for the missing order ID. It should not claim a shipment status that was never fetched.
4. On **Yes**, **Java validates and reads** checks the input and limits the lookup to the account the application trusts.
5. **Java validates and reads** turns the operation’s outcome into **Tool result**, so the model sees either the relevant fact or an explicit reason it could not be confirmed.
6. **Tool result** informs **Reply based on result**. The model can translate `SHIPPED` into ordinary language without becoming the source of that status.

Test the part you own without the model first. Pass `1842`, an unknown ID, an invalid ID, and a valid ID that belongs to another account. Check the result fields exactly. Then make a provider-backed check for the complete interaction: did the model request the right tool, pass the expected ID, and avoid claiming a status when the lookup did not succeed? Check the behavior, not a particular sentence.

If you can trace a shipping claim back to an authorized lookup result, the design has a useful boundary: the model interprets the question and writes the reply, while Java controls access and supplies the fact. That boundary is what you want to preserve when you add more tools.

**Key points**
- Start with one read-only tool and a question that needs current application data.
- Test deterministic Java outcomes separately from the model’s tool choice and prose.
- Keep the application responsible for the fact, even when the model writes the answer.
