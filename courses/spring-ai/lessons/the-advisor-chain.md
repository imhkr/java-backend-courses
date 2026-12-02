# The Advisor Chain

Your returns desk has a Spring AI endpoint that drafts replies for support agents. You write a short instruction, pass in a customer’s question, and ask the model for a reply. It works until a customer asks whether the refund has actually been issued. The model has no access to payment records, but it still writes, “Your refund is already on its way.”

You add a rule to the endpoint: never claim a refund has been issued without verified payment data. Then an escalation endpoint needs the same rule. A batch job that drafts replies needs it too. Before long, three callers own three copies of a restriction that should have one owner.

There’s a second problem: you can see that the HTTP endpoint took two seconds, but you don’t know how much of that time was spent in the model call. You want to measure the same portion of the request in all three callers, without making each one take its own timestamps.

You move the instruction and the timer into two reusable components. One changes the text sent to the model; the other times the work that runs after it. Now their order matters: put the timer first and it includes the instruction change; put it second and it doesn’t.

**An advisor chain is an ordered set of Spring AI components that can inspect or change a `ChatClient` request on the way to the model and inspect or change the response on the way back.**

## What Belongs in the Chain

A `ChatClient` is Spring AI’s fluent Java interface for preparing a chat request and obtaining a response. A *prompt* is the model input, including a list of messages. A *system message* supplies instructions, while a *user message* carries the question or task. In the returns desk, the caller owns the user’s question and the immediate task; a shared advisor owns the instruction that applies to every returns draft.

An *advisor* is a component you attach to the client or to a single request. A *call advisor* handles the blocking path, where the caller waits for a result. A *stream advisor* handles the streaming path, where the caller receives pieces over time. Start with call advisors here: the support agent sees a complete draft and reviews it before sending.

```mermaid
flowchart LR
    Desk["Returns desk"] --> Client["Returns client"]
    Batch["Draft batch"] --> Client
    Client --> Policy["Returns policy"]
    Policy --> Model["Chat model"]
    Model --> Review["Draft for review"]
```
1. **Returns desk** sends a question to **Returns client** when an agent requests a draft.
2. **Draft batch** uses the same **Returns client**, so it does not need a copy of the policy.
3. **Returns client** passes the prepared request to **Returns policy**, the advisor attached to that client.
4. **Returns policy** adds an instruction before the request reaches **Chat model**, the component that generates the reply.
5. **Chat model** supplies the text for **Draft for review**. The picture shows the data flow; in code, the reply returns through the advisor chain before the caller displays it.

The useful test for an advisor is whether you can explain the behavior without naming a particular endpoint. “All returns drafts must say when refund status is unknown” passes that test. “Load case 482 from the database and check whether the signed-in agent may see it” does not. Do the access check in application code before you create the model request. The advisor can help shape the draft, but an instruction to the model is not an access check.

Scope is as important as reuse. A *default advisor* is attached to a particular `ChatClient` when you build it. Use a dedicated returns client if its rule belongs to returns work but not to, say, a catalog assistant. A *request advisor* is attached to one prompt using `.advisors(...)`. That’s useful for a diagnostic, but it’s a poor place for a rule every caller is supposed to remember.

An advisor can also decide not to call the next component. That’s called *short-circuiting*: it returns a response or throws before the remaining advisors or the model run. A read-through cache could return a stored answer this way. A policy advisor that is only supposed to change the instructions should instead delegate once and return the result. That makes model calls easy to count and reasons for stopping easy to find.

**Key points**
- Put reusable model-request behavior in an advisor; keep authorization and business decisions in application code.
- Attach a required instruction to the client that owns it, rather than asking each caller to attach it.
- Use a call advisor for `.call()` and a stream advisor for `.stream()`; one interface does not implement the other path.

## Build a Returns Client

The sample client has two advisors. `ReturnsPolicyAdvisor` adds a system instruction without replacing the existing one. `DraftTimingAdvisor` measures elapsed time around the rest of the blocking chain. The timing advisor uses a smaller order value, so it starts first and finishes last.

The policy is a fixed string. It does not tell the model how to interpret a customer-provided status code or decide that a payment happened. Its job is narrower: when the prompt has no verified status, write a draft that says so.

```mermaid
flowchart LR
    Caller["Draft caller"] --> Timer["Draft timer"]
    Timer --> Policy["Returns policy"]
    Policy --> Model["Chat model"]
    Model --> Reply["Draft reply"]
```
1. **Draft caller** asks the client for a complete draft, entering the chain at **Draft timer**.
2. **Draft timer** records the start time, then delegates to **Returns policy**.
3. **Returns policy** appends the fixed instruction and delegates with the updated prompt to **Chat model**.
4. The response from **Chat model** returns through **Returns policy**, which leaves it unchanged, and **Draft timer**, which logs elapsed time. The client then extracts the text as **Draft reply** and returns it to **Draft caller**.

Use the OpenAI starter, `org.springframework.ai:spring-ai-starter-model-openai`, with `org.springframework.ai:spring-ai-bom:2.1.0` imported in dependency management. The code uses the auto-configured `ChatClient.Builder` and assumes the application has a configured model provider. Keep the provider credential out of source control:

```yaml
spring:
  ai:
    openai:
      api-key: ${OPENAI_API_KEY}
```

The policy implements `CallAdvisor`. Spring AI gives it a `ChatClientRequest`, which carries the prompt and a context map for data shared among advisors. `mutate()` starts from the existing request. `augmentSystemMessage(...)` starts from the existing system message. Together, these operations keep the rest of the request intact while making the change explicit.

```java
package com.example.returns;

import org.springframework.ai.chat.client.ChatClientRequest;
import org.springframework.ai.chat.client.ChatClientResponse;
import org.springframework.ai.chat.client.advisor.api.CallAdvisor;
import org.springframework.ai.chat.client.advisor.api.CallAdvisorChain;
import org.springframework.ai.chat.messages.SystemMessage;

public final class ReturnsPolicyAdvisor implements CallAdvisor {

    private static final String POLICY = """
            Never claim that a refund was issued without verified payment data.
            If the refund status is unknown, say so.
            """;

    @Override
    public ChatClientResponse adviseCall(ChatClientRequest request, CallAdvisorChain chain) {
        var prompt = request.prompt().augmentSystemMessage(
                system -> new SystemMessage(system.getText() + "\n\n" + POLICY)); // Preserve the caller's instruction.
        return chain.nextCall(request.mutate().prompt(prompt).build());
    }

    @Override
    public String getName() {
        return "returns-policy";
    }

    @Override
    public int getOrder() {
        return 100;
    }
}
```

The timer uses `System.nanoTime()` to measure a duration. Unlike a wall-clock timestamp, this measurement is meant for elapsed time. The start value is a local variable because the same advisor object may serve several requests at once. The `finally` block runs on success and failure. It does not swallow a model exception.

```java
package com.example.returns;

import java.lang.System.Logger;
import java.lang.System.Logger.Level;
import java.util.concurrent.TimeUnit;

import org.springframework.ai.chat.client.ChatClientRequest;
import org.springframework.ai.chat.client.ChatClientResponse;
import org.springframework.ai.chat.client.advisor.api.CallAdvisor;
import org.springframework.ai.chat.client.advisor.api.CallAdvisorChain;

public final class DraftTimingAdvisor implements CallAdvisor {

    private static final Logger LOGGER =
            System.getLogger(DraftTimingAdvisor.class.getName());

    @Override
    public ChatClientResponse adviseCall(ChatClientRequest request, CallAdvisorChain chain) {
        long startedAt = System.nanoTime();
        try {
            return chain.nextCall(request);
        }
        finally {
            long elapsedMillis = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt);
            LOGGER.log(Level.DEBUG, "Returns draft chain took {0} ms", elapsedMillis);
        }
    }

    @Override
    public String getName() {
        return "returns-draft-timing";
    }

    @Override
    public int getOrder() {
        return 0;
    }
}
```

Build the client once. `@Qualifier` identifies the returns-specific client if the application also defines other clients. The service receives it through its constructor and supplies the task and customer text on every call.

```java
package com.example.returns;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class ReturnsAiConfiguration {

    @Bean
    ChatClient returnsChatClient(ChatClient.Builder builder) {
        return builder
                .defaultAdvisors(new DraftTimingAdvisor(), new ReturnsPolicyAdvisor())
                .build();
    }
}
```

```java
package com.example.returns;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;

@Service
public class ReturnsDraftService {

    private final ChatClient chatClient;

    public ReturnsDraftService(@Qualifier("returnsChatClient") ChatClient chatClient) {
        this.chatClient = chatClient;
    }

    public String draft(String customerQuestion) {
        return chatClient.prompt()
                .system("Write a short support reply for an agent to review.")
                .user(user -> user.text("{question}").param("question", customerQuestion))
                .call()
                .content();
    }
}
```

The template is fixed, and the customer’s text is a value for `question`, not the template itself. It still enters the prompt as untrusted text. Keeping it in the user message preserves its role; it does not guarantee that the model will disregard instructions embedded in the question.

**Key points**
- Use `request.mutate()` and carry forward the request instead of rebuilding unrelated fields.
- Give advisors explicit, distinct order values when one wraps another.
- Store request-specific values in local variables, not in fields on shared advisor objects.

## Under the Hood

There are two lifetimes to keep separate. During startup, Spring creates the configuration bean, invokes the `returnsChatClient` factory method, and injects the resulting client into `ReturnsDraftService`. The builder records references to the two default advisors. Building the client does not send a prompt to the model. The advisor objects are long-lived; the prompt, request wrapper, and chain traversal for a particular draft are not.

At runtime, `prompt()` starts a request from the client’s defaults. `.system(...)` records the draft instruction, `.user(...)` supplies the customer question, and `.call()` selects blocking execution. The terminal `.content()` operation consumes the call result and extracts text. Merely building the client or configuring a prompt is not a model invocation.

```mermaid
sequenceDiagram
    participant C as Client
    participant H as Chain
    participant T as Timer
    participant P as Policy
    participant M as Model
    C->>H: nextCall with request
    H->>T: adviseCall
    T->>H: nextCall with request
    H->>P: adviseCall
    P->>H: nextCall with updated ChatClientRequest
    H->>M: call with prompt
    M-->>H: ChatResponse
    H-->>P: ChatClientResponse
    P-->>H: Return response
    H-->>T: Return response
    T-->>H: Log time and return
    H-->>C: Return response
```
1. **Client** enters **Chain** with a `ChatClientRequest`; this is the request both advisors see before either changes it.
2. **Chain** invokes `adviseCall` on **Timer** first because its order is `0`. **Timer** records the start and calls back into **Chain** with the original request.
3. **Chain** gives **Policy**, whose order is `100`, its turn. **Policy** augments the system message and passes the new prompt in a replacement request to **Chain**.
4. The terminal work in **Chain** calls **Model** with the resulting prompt. **Model** returns a `ChatResponse`, the model-facing reply.
5. **Chain** makes the result available to **Policy** as a `ChatClientResponse`, the response type used by advisors. **Policy** returns that wrapper to **Chain** unchanged.
6. **Chain** returns the result to **Timer**. **Timer** logs the duration and returns the wrapper to **Chain** unchanged.
7. **Chain** returns the wrapper to **Client**, which extracts the text requested by `.content()`.

The actual path is worth tracing because the diagram collapses the terminal model-calling advisor into **Chain**. That terminal work is not a second model call after all the advisors return. It takes place *inside* the last delegation, with both custom advisors still on the Java call stack.

1. `DefaultChatClient` implements `ChatClient`. It assembles the configured input into a `Prompt`, which holds messages and model options, and puts it in a `ChatClientRequest`. The wrapper also carries the advisor context map. The map is for chain coordination, not part of the model input unless a component explicitly copies its data into the prompt.
2. Spring AI’s `DefaultAroundAdvisorChain` prepares the ordered traversal. It keeps separate call and stream paths for advisors that implement the corresponding interfaces. The blocking path uses a deque: each `nextCall(...)` takes the next `CallAdvisor` and calls its `adviseCall(...)`. Smaller order values go first. When an advisor gets the chain, the next entry is the one *after* that advisor.
3. The timer enters `adviseCall(...)` with the caller’s request and invokes `nextCall(...)`. No new Java thread is started by either custom advisor. The timer is suspended in the ordinary sense that its method has not returned; its start value remains in its stack frame while the downstream work runs.
4. The policy constructs an updated `Prompt` and replaces the prompt in the request passed downstream. This explains why an advisor that inspects a request *before* the policy sees different text from one that inspects it *after* the policy. It also explains why changing the prompt inside the policy does not change the original request reference held by the timer.
5. `ChatModelCallAdvisor` is the terminal advisor for this path. It calls `ChatModel.call(Prompt)` with the final prompt. The provider-specific implementation handles the provider request and creates a `ChatResponse`; the advisor exposes that result through `ChatClientResponse`.
6. The same Java calls unwind in reverse order. A downstream advisor can return a modified response, and the upstream advisor receives that version. In the sample, the policy does not transform the response. The timer observes the duration and leaves the response alone.

This is why “before and after” behavior fits one method: the call to `nextCall(...)` is the boundary. Code above it runs on the way in. Code after it runs when downstream returns normally, and code in `finally` runs even when downstream throws. Reverse order is a consequence of nesting, not a second sort of the advisors.

That deque also explains why you should not call `nextCall(...)` twice as a homemade retry. The second call advances a traversal that the first call already consumed. It does not replay the same suffix from the beginning. If you later introduce retries, choose a boundary that starts a fresh invocation and make the retry behavior explicit.

### See It Yourself

Set breakpoints in `DraftTimingAdvisor.adviseCall`, `ReturnsPolicyAdvisor.adviseCall`, `DefaultAroundAdvisorChain.nextCall`, and `ChatModelCallAdvisor.adviseCall`. With a configured provider, invoke `draft(...)` once. At the timer breakpoint, inspect `request.prompt()`; at the terminal advisor, inspect it again. The task instruction is still present, with the returns rule appended. Step back out of the call to see the policy return before the timer logs. Use a synthetic customer question so you can inspect the prompt without exposing real support data.

**Key points**
- Startup builds and wires the client; a terminal request operation runs the chain for a draft.
- `nextCall(...)` advances the current traversal; it does not create a fresh invocation.
- The terminal advisor calls the model; custom advisors resume in reverse order.

## Production: Cost, Failure, and Scope

The most expensive line in a small advisor can be one nobody notices. Put a database lookup or another model call before `nextCall(...)`, and every caller of the client now pays for it. Under load, slow downstream work also holds the blocking request open longer. Before attaching an advisor as a default, ask which resource it uses, how long it can wait, and what the caller gets if it fails.

```mermaid
flowchart TD
    Request["Draft request"] --> Check["Need verified status"]
    Check -->|No| Draft["Draft with unknown status"]
    Check -->|Yes| Lookup["Authorized status lookup"]
    Lookup -->|Verified| Evidence["Draft with verified evidence"]
    Lookup -->|Unavailable| Stop["Stop status-specific draft"]
```
1. **Draft request** reaches **Need verified status**, an application decision made before calling the client.
2. The **No** branch goes to **Draft with unknown status**. The application may ask for a general reply without claiming any payment outcome.
3. The **Yes** branch goes to **Authorized status lookup**. Application code checks access and obtains the status from its trusted source.
4. The **Verified** branch goes to **Draft with verified evidence**. The application includes only the facts the draft needs.
5. The **Unavailable** branch goes to **Stop status-specific draft**. The application does not ask the model to fill in a missing fact.

### Don’t move customer text into the system message

Here is a policy advisor that changes the system message in the wrong way. It takes the customer’s original words and places them alongside application instructions.

```java
package com.example.returns;

import org.springframework.ai.chat.client.ChatClientRequest;
import org.springframework.ai.chat.client.ChatClientResponse;
import org.springframework.ai.chat.client.advisor.api.CallAdvisor;
import org.springframework.ai.chat.client.advisor.api.CallAdvisorChain;
import org.springframework.ai.chat.messages.SystemMessage;

public final class UnsafeReturnsPolicyAdvisor implements CallAdvisor {

    @Override
    public ChatClientResponse adviseCall(ChatClientRequest request, CallAdvisorChain chain) {
        var prompt = request.prompt().augmentSystemMessage(system ->
                new SystemMessage(system.getText() + "\n" + request.prompt().getUserMessage().getText())); // Wrong: elevates customer text.
        return chain.nextCall(request.mutate().prompt(prompt).build());
    }

    @Override
    public String getName() {
        return "unsafe-returns-policy";
    }

    @Override
    public int getOrder() {
        return 100;
    }
}
```

Use `ReturnsPolicyAdvisor` instead. It appends only application-owned text and leaves the customer’s question in its original role. Even with the correct implementation, the user can still try a *prompt injection*: text that asks the model to ignore its instructions or invent evidence. If a customer-facing system must never claim a refund without evidence, enforce that rule outside the model. For a status-only reply, a fixed template populated from a verified status may be a better choice than generation.

### Measure what you intend to measure

`DraftTimingAdvisor` measures everything downstream of its own entry, through return or failure. It does not measure request setup before entry, time an HTTP request spent waiting before your service ran, or the time an agent takes to read the reply. It is also not pure provider latency: any advisor ordered between it and the terminal model call is included. Name it a chain duration, as the sample does.

Enable the sample timer while investigating a slow draft:

```yaml
logging:
  level:
    com.example.returns.DraftTimingAdvisor: DEBUG
```

Log the duration, not the entire prompt. Refund questions may contain personal or payment-related information, and a timer does not need either. For production monitoring, record counts and durations by a small set of bounded labels, such as outcome and operation. Don’t use a question, customer ID, or case ID as a metric label; each distinct value creates another time series.

### Decide how failures leave the chain

If the model call fails, the sample timer still logs its duration and the failure reaches the service boundary. Map that failure there to something the agent can act on, such as “Draft unavailable; write a manual reply.” Do not turn a provider failure into a plausible default draft that the agent could mistake for a successful generation.

Also decide what to do with a successful call that provides no usable text. The application should not send a blank draft or treat the absence of an exception as proof that there is something to display. The timer’s job is to report elapsed time; whether a response is suitable for review belongs at the service boundary.

**Key points**
- Keep trusted instructions separate from customer text, and enforce critical rules outside the model.
- Treat network and database work in default advisors as a cost paid by every caller.
- Measure the chain without logging its prompts, and keep failures visible to the caller.

## What the Advisor Chain Is NOT

Advisors sit between a particular client invocation and its chat model. That boundary makes them useful, but it also tells you which other mechanisms they cannot replace.

```mermaid
flowchart TD
    Need["Requirement"] -->|HTTP access| Security["Web security"]
    Need -->|Reusable prompt rule| Advisor["Client advisor"]
    Need -->|Stored conversation| History["Memory component"]
    Need -->|Stream processing| Stream["Stream advisor"]
```
1. **Requirement** is the behavior you want to add. Choose its owner by asking where the behavior must take effect.
2. **HTTP access** goes to **Web security** because access must be decided before someone can reach the draft operation.
3. **Reusable prompt rule** goes to **Client advisor** because the behavior belongs at model invocation and several callers need it.
4. **Stored conversation** goes to **Memory component** because retaining messages requires storage and a way to identify the conversation.
5. **Stream processing** goes to **Stream advisor** because an incremental response follows a different advisor path from the blocking call in this lesson.

### Not an HTTP filter

An HTTP filter sees web requests. A chat advisor sees model invocations made through a configured client. A batch job can use the client without any HTTP request; one web request can call the client twice. That is why the chain is the right place for a rule about the prompt and the wrong place to assume that HTTP authentication or authorization has happened.

### Not conversation storage

The context map lets advisors on the same invocation exchange data. It does not create a conversation across calls. Use a memory component when you need to load earlier messages and store new ones under a conversation identifier. A memory advisor can connect that component to the chain, but the chain itself is not the storage mechanism. Don’t simulate it by keeping the last message in a field on a shared advisor: different users’ requests can overlap and read or overwrite that field.

### Not automatic streaming support

Changing the caller from `.call()` to `.stream()` is not a safe refactor for this client. The two sample advisors implement only `CallAdvisor`, so the blocking policy and timer do not follow the caller onto the streaming path. A streaming client needs the equivalent policy implemented as a `StreamAdvisor`. A stream timer must measure the lifetime of the subscription, including completion, failure, or cancellation, not just how long it takes to obtain the object that represents the stream. Test both paths before offering both.

**Key points**
- Advisors wrap model invocations, not incoming HTTP traffic.
- Advisor context is for one invocation; conversation history needs an explicit memory component.
- A `CallAdvisor` provides no coverage for the streaming path.

## Putting It All Together

You can verify the most important contract without a provider account: the next advisor receives the draft instruction, the refund rule, and the original user question, and is called exactly once. A test at this boundary says something more useful than checking whether the model happened to phrase one sample answer correctly.

```mermaid
flowchart LR
    Input["Test request"] --> Policy["Returns policy"]
    Policy --> Next["Mock CallAdvisorChain"]
    Next --> Result["Contract assertions"]
```
1. **Test request** supplies a fixed system instruction and a synthetic customer question.
2. **Returns policy** rewrites the system message and delegates with the modified request.
3. **Mock CallAdvisorChain** returns a stubbed response without contacting a provider. The test then verifies the delegation and captures its request.
4. **Contract assertions** confirm one delegation, preservation of the original instruction and user question, addition of the rule, and return of the downstream response.

This test uses JUnit Jupiter and Mockito. It tests the policy’s part of the contract, not Spring AI’s sorting or a provider’s ability to follow the instructions.

```java
package com.example.returns;

import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.ai.chat.client.ChatClientRequest;
import org.springframework.ai.chat.client.ChatClientResponse;
import org.springframework.ai.chat.client.advisor.api.CallAdvisorChain;
import org.springframework.ai.chat.messages.SystemMessage;
import org.springframework.ai.chat.messages.UserMessage;
import org.springframework.ai.chat.prompt.Prompt;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ReturnsPolicyAdvisorTest {

    @Test
    void addsPolicyWithoutChangingTheUserMessage() {
        String instruction = "Write a draft for review.";
        String question = "Has my refund gone through?";
        var prompt = new Prompt(List.of(new SystemMessage(instruction), new UserMessage(question)));
        var request = new ChatClientRequest(prompt, Map.of());
        var chain = mock(CallAdvisorChain.class);
        var downstream = mock(ChatClientResponse.class);
        when(chain.nextCall(any(ChatClientRequest.class))).thenReturn(downstream);

        var response = new ReturnsPolicyAdvisor().adviseCall(request, chain);

        var captured = ArgumentCaptor.forClass(ChatClientRequest.class);
        verify(chain).nextCall(captured.capture());
        var forwardedPrompt = captured.getValue().prompt();
        assertTrue(forwardedPrompt.getSystemMessage().getText().startsWith(instruction + "\n\n"));
        assertTrue(forwardedPrompt.getSystemMessage().getText()
                .contains("Never claim that a refund was issued without verified payment data."));
        assertEquals(question, forwardedPrompt.getUserMessage().getText());
        assertEquals(instruction, request.prompt().getSystemMessage().getText());
        assertSame(downstream, response);
    }
}
```

A separate client-level test should answer the ordering question. Build the returns client with a test `ChatModel` that records the `Prompt` it receives. Check that the model sees the policy, that it is invoked once, and that a failure remains visible to the caller. If you add a second advisor that rewrites instructions, assert the final prompt there. Testing each rewrite in isolation won’t tell you what happens when one rewrite follows the other.

The result is a narrow client with an explicit path: the support application supplies the task, the advisor adds the shared instruction, and the timer wraps the work you chose to measure. The application still decides what is verified, what can be shown, and what to do when no draft is available. Add another advisor only when its placement in that path makes the behavior easier to understand and verify.

**Key points**
- Unit-test what each advisor forwards and what it returns.
- Use a client-level test to verify the final prompt and number of model invocations.
- Keep the application responsible for verified facts and the decision to send a reply.
