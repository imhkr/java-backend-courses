# Prompt Templates and Chat Memory

An operator at Dock 3 reports that a thermal printer skips every third label. Your Spring Boot service sends that sentence to a chat model, a service that generates replies from a list of messages. The reply is plausible, but it guesses at the printer model and gives the operator six things to try.

You fix the first problem by telling the model what job it has, what facts it can use, and how to format the reply. Now the operator gets one next check. Then they ask, “What should I check before changing settings?” The service sends only that sentence, so the model no longer sees the symptom.

You try retaining previous messages. The follow-up works, until a second operator opens the app and gets advice about Dock 3. Both conversations used the same lookup key. The model didn't mix up the operators; your application gave it messages from the wrong conversation.

The fix is to separate two decisions. A prompt—the input you send to the model—expresses the job and the current request. Your application decides which earlier messages, if any, belong with that request.

**A prompt template fills named placeholders in reusable prompt text, and chat memory selects earlier messages for a specific conversation so the next request has the context it needs.**

## Design the Prompt Before You Render It

Start with what the operator needs: one useful check based on the symptom they reported. A prompt that says only “Help with this printer” leaves the model to decide how much advice to give, which facts to assume, and what to do when information is missing. Make those decisions explicit:

- **Role:** Act as a warehouse printer support assistant.
- **Task:** Suggest one next check for the reported issue.
- **Context:** The operator reports that the thermal printer at Dock 3 skips every third label.
- **Format:** Write two lines labeled `Likely cause:` and `First check:`.
- **Constraints:** Don't invent a printer model or claim a check was performed; ask for the symptom if it's missing.

The word *role* has two meanings here. “Warehouse printer support assistant” is a persona described in text. A **message role** is a label on a message: `system` for application instructions, `user` for a request or supplied data, and `assistant` for model output. Keep the application instructions separate from the operator's words. The distinction gives the model useful structure, but it isn't a security check.

```mermaid
flowchart LR
    A["Support policy"] --> D["System message"]
    B["Opening template"] --> E["Rendered user text"]
    C["Printer profile and symptom"] --> E
    E --> F["User message"]
    D --> G["Prompt"]
    F --> G
```
1. **Support policy** becomes the **System message**. It defines the job, reply format, and limits that apply on every turn.
2. **Opening template** supplies the fixed labels in **Rendered user text**. **Printer profile and symptom** supply the values that change from one report to the next.
3. **Rendered user text** becomes the **User message**. The symptom remains operator-supplied data rather than becoming application policy.
4. **System message** and **User message** make up the **Prompt** for the current turn. The conversation memory will be added separately.

In Spring AI, `PromptTemplate.render(...)` substitutes values into text. The default renderer recognizes placeholders such as `{symptom}`. The opening request uses a template because it has two named inputs. A follow-up needs no substitution: it can carry the operator's question as-is. Both paths construct a `Prompt` explicitly so the message roles are visible in code.

`src/main/java/com/example/printers/PrinterPrompts.java`:

```java
package com.example.printers;

import java.util.List;
import java.util.Map;

import org.springframework.ai.chat.messages.SystemMessage;
import org.springframework.ai.chat.messages.UserMessage;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.ai.chat.prompt.PromptTemplate;

public final class PrinterPrompts {

    private static final String POLICY = """
            You are a warehouse printer support assistant.
            Suggest one next check for the reported issue.
            Reply with two lines labeled Likely cause: and First check:.
            Do not invent a printer model or claim a check was performed.
            If the symptom is missing, write Likely cause: Unknown
            and ask for the symptom on the First check: line.
            """;

    private static final String OPENING_TEMPLATE = """
            Printer profile: {printerProfile}
            Reported symptom: {symptom}
            """;

    private PrinterPrompts() {
    }

    public static Prompt opening(String printerProfile, String symptom) {
        String text = new PromptTemplate(OPENING_TEMPLATE)
                .render(Map.of("printerProfile", printerProfile,
                        "symptom", symptom == null || symptom.isBlank()
                                ? "Not provided" : symptom));
        return withUserText(text);
    }

    public static Prompt followUp(String question) {
        return withUserText(question);
    }

    private static Prompt withUserText(String text) {
        return new Prompt(List.of(new SystemMessage(POLICY), new UserMessage(text)));
    }
}
```

The wrong way to use a template is to concatenate operator text into the template *source* before rendering it. Suppose the printer display literally shows `{paper}`. In this version, the renderer sees that text as part of its template rather than as a value. It can interpret `paper` as a placeholder.

```java
package com.example.printers;

import java.util.Map;

import org.springframework.ai.chat.prompt.PromptTemplate;

public final class ConcatenatedPrinterPrompt {

    private ConcatenatedPrinterPrompt() {
    }

    public static String render(String symptom) {
        return new PromptTemplate("Reported symptom: " + symptom)
                .render(Map.of()); // Operator text becomes template source.
    }
}
```

In `PrinterPrompts`, the template source is fixed and the symptom is a value. A literal `{paper}` in that value stays text. That fixes a rendering problem, not **prompt injection**: an attempt to get a model to follow instructions supplied as data. The model still reads the operator's words, so don't put secrets in a prompt or trust a reply to authorize an action.

**Key points**
- Specify role, task, context, format, and constraints before choosing the template syntax.
- Keep application instructions in a system message and operator input in a user message.
- Pass changing text as template values; don't build template source from it.

## Give Each Conversation Its Own Memory

The question “What should I check before changing settings?” needs an earlier message to make sense. `ChatMemory` is Spring AI's interface for storing and retrieving messages by **conversation ID**, an application-chosen key for one thread. A **thread** is one continuing exchange about a particular issue. An operator may have several threads; their operator ID alone would mix those issues together.

`MessageWindowChatMemory` keeps a bounded window of messages for each ID. A `ChatMemoryRepository` stores those lists; the window decides which messages to keep. Use a 12-message window here. With one user message and one assistant message per completed turn, that's roughly six turns. The window counts messages, not turn pairs, and doesn't promise to keep both sides of every exchange.

`MessageChatMemoryAdvisor` connects that memory to `ChatClient`. An **advisor** is a component that can inspect or change a request on its way to the model and inspect the response on its way back. Install the advisor once on the client. Supply the conversation ID on **each call**, because the client serves many threads.

```mermaid
flowchart TD
    A["PrinterSupport"] --> B["ChatClient"]
    B --> C["MessageChatMemoryAdvisor"]
    C --> D["MessageWindowChatMemory"]
    D --> E["ChatMemoryRepository"]
```
1. **PrinterSupport** sends **ChatClient** the current prompt and the conversation ID. The ID travels as a separate advisor parameter, not as text for the model.
2. **ChatClient** runs **MessageChatMemoryAdvisor** for the request. The advisor connects the current turn to earlier messages.
3. **MessageChatMemoryAdvisor** uses **MessageWindowChatMemory** to load and save messages under that ID.
4. **MessageWindowChatMemory** uses **ChatMemoryRepository** for storage. The memory policy stays the same whether the repository is local or backed by a database.

For a standalone example, use this `pom.xml`. The Spring AI bill of materials, or **BOM**, supplies versions for the Spring AI artifacts. This app needs no web server.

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
    <artifactId>printer-support</artifactId>
    <version>0.0.1-SNAPSHOT</version>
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
            <artifactId>spring-boot-starter</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-starter-model-openai</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-test</artifactId>
            <scope>test</scope>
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

Set `OPENAI_API_KEY` and `SUPPORT_CHAT_MODEL` in the environment. Choose a chat model available to your account. Keep the key out of the repository.

`src/main/resources/application.yml`:

```yaml
spring:
  ai:
    openai:
      api-key: "${OPENAI_API_KEY}"
      chat:
        options:
          model: "${SUPPORT_CHAT_MODEL}"
```

Boot supplies the `ChatClient.Builder` and, for this setup, an in-memory `ChatMemoryRepository`. The application defines the memory bean to choose the window size. The `demo` profile runs two calls under one generated ID. Generating the ID once, rather than before each call, is what lets the follow-up find the opening exchange.

`src/main/java/com/example/printers/SupportApplication.java`:

```java
package com.example.printers;

import java.util.UUID;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.client.advisor.MessageChatMemoryAdvisor;
import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.ai.chat.memory.ChatMemoryRepository;
import org.springframework.ai.chat.memory.MessageWindowChatMemory;
import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Profile;

@SpringBootApplication
public class SupportApplication {

    public static void main(String[] args) {
        SpringApplication.run(SupportApplication.class, args);
    }

    @Bean
    ChatMemory supportMemory(ChatMemoryRepository repository) {
        return MessageWindowChatMemory.builder()
                .chatMemoryRepository(repository)
                .maxMessages(12)
                .build();
    }

    @Bean
    ChatClient supportChatClient(ChatClient.Builder builder, ChatMemory memory) {
        return builder
                .defaultAdvisors(MessageChatMemoryAdvisor.builder(memory).build())
                .build();
    }

    @Bean
    @Profile("demo")
    CommandLineRunner demo(PrinterSupport support) {
        return args -> {
            String conversationId = UUID.randomUUID().toString();
            System.out.println(support.start(conversationId,
                    "Dock 3 thermal label printer", "Skips every third label"));
            System.out.println(support.followUp(conversationId,
                    "What should I check before changing settings?"));
        };
    }
}
```

`src/main/java/com/example/printers/PrinterSupport.java`:

```java
package com.example.printers;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.stereotype.Service;

@Service
public final class PrinterSupport {

    private final ChatClient chatClient;

    public PrinterSupport(ChatClient chatClient) {
        this.chatClient = chatClient;
    }

    public String start(String conversationId, String printerProfile, String symptom) {
        return ask(conversationId, PrinterPrompts.opening(printerProfile, symptom));
    }

    public String followUp(String conversationId, String question) {
        return ask(conversationId, PrinterPrompts.followUp(question));
    }

    private String ask(String conversationId, Prompt prompt) {
        if (conversationId == null || conversationId.isBlank()) {
            throw new IllegalArgumentException("A conversation ID is required");
        }

        String answer = chatClient.prompt(prompt)
                .advisors(spec -> spec.param(ChatMemory.CONVERSATION_ID, conversationId))
                .call()
                .content();

        if (answer == null || answer.isBlank()) {
            throw new IllegalStateException("The model returned no reply text");
        }
        return answer;
    }
}
```

The service checks that a key was supplied. It doesn't check who owns that key. The command-line runner creates and uses its own ID, so it doesn't need an ownership check. A web endpoint must do more before it calls this service.

**Key points**
- Memory is scoped to a thread, not to a client object or an operator.
- Configure the advisor once and pass `ChatMemory.CONVERSATION_ID` on every turn.
- The window controls how much history to keep; the repository controls where it lives.

## Under the Hood

At startup, Boot creates the chat model and the client builder. Your beans build a `MessageWindowChatMemory` backed by the repository, then build a `ChatClient` with a `MessageChatMemoryAdvisor`. Those objects are reusable. A specific thread's list is read on a request, not when the client is built, because the client has no conversation ID at startup.

At run time, `PrinterPrompts` constructs the current `Prompt`, which carries an ordered list of messages and can also carry model options. `chatClient.prompt(prompt)` starts a request specification, and `.advisors(...)` adds the ID to the request's advisor context. This context is a map used to carry application data through the advisor chain. It isn't another message. The terminal `call().content()` expression drives the blocking call and gives the caller the reply text.

```mermaid
sequenceDiagram
    participant App as Caller
    participant Client as ChatClient
    participant Chain as CallAdvisorChain
    participant Advisor as Memory advisor
    participant Window as Chat memory
    participant ModelAdvisor as Model-call advisor
    participant Model as Chat model
    App->>Client: Call and read content
    Client->>Chain: Start with request and advisor context
    Chain->>Advisor: Invoke with request and context
    Advisor->>Window: Read prior messages by ID
    Window-->>Advisor: Return message list
    Advisor->>Advisor: Build enriched prompt
    Advisor->>Window: Save current user message
    Advisor->>Chain: Pass enriched request to nextCall
    Chain->>ModelAdvisor: Invoke terminal advisor
    ModelAdvisor->>Model: Call model with enriched prompt
    Model-->>ModelAdvisor: Return ChatResponse
    ModelAdvisor-->>Chain: Return ChatClientResponse
    Chain-->>Advisor: Return wrapped response
    Advisor->>Window: Save assistant output
    Advisor-->>Chain: Return wrapped response
    Chain-->>Client: Return wrapped response
    Client-->>App: Return reply text
```
1. **Caller** asks **ChatClient** for reply text. At this point the current prompt and the conversation ID are already set.
2. **ChatClient** starts the **CallAdvisorChain**, which invokes **Memory advisor** with the request and advisor context. The advisor reads the ID from that context.
3. **Memory advisor** asks **Chat memory** for earlier messages. **Chat memory** returns the list for that ID, or an empty list if there is no history.
4. **Memory advisor** builds an enriched prompt that includes the earlier messages. They remain separate messages with their original roles, not lines pasted into the system policy.
5. **Memory advisor** saves the current user message in **Chat memory** before continuing. That's why a failed model call can leave an unanswered user message.
6. **Memory advisor** passes the enriched request to `CallAdvisorChain.nextCall(...)`. The terminal **Model-call advisor** sends the prompt to **Chat model**.
7. **Chat model** returns a `ChatResponse` to the **Model-call advisor**, which wraps it in a `ChatClientResponse`. The wrapped response travels back through the chain to **Memory advisor**.
8. **Memory advisor** saves the returned assistant output in **Chat memory** and returns the wrapped response through the chain to **ChatClient**.
9. **ChatClient** extracts the reply text and returns it to **Caller**. At this point the memory writes on the successful path have already happened.

On the call path, `ChatClientRequest` carries the prompt and advisor context. A `CallAdvisor` can pass a changed request onward through `CallAdvisorChain`. The model-facing call is `ChatModel.call(Prompt)`, with a `ChatResponse` coming back. A `Generation` in that response contains the assistant output. The model doesn't have to know why some of the user and assistant messages came from an earlier turn; it gets the resulting message list as input for this call.

Storage work happens at more than one point. `MessageWindowChatMemory.get(...)` reads the list via `ChatMemoryRepository.findByConversationId(...)`. Adding messages requires loading the stored list, merging new messages, dropping older messages as the window fills, and persisting the retained list with `saveAll(...)`. With the in-memory repository, these lists live in a map in the application's JVM. With a database repository, the repository calls can involve database round trips. The first read builds this call's prompt; the writes update what a future call can read.

The sample uses the synchronous path. Its calling thread runs the request-side advisor work and waits for the model response before running the response-side work. There is no separate memory worker that orders turns for you. If two web requests use the same ID, two calling threads can run this sequence at the same time.

### See It Yourself

Set breakpoints in `MessageWindowChatMemory.get(...)` and `MessageWindowChatMemory.add(...)`. Set another in the implementation of `ChatModel.call(Prompt)` to inspect `Prompt.getInstructions()`. Run the demo with those breakpoints active:

```bash
mvn spring-boot:run -Dspring-boot.run.profiles=demo
```

On the first `get(...)`, inspect the empty window. Watch the user message being added before the model call and the assistant output being added after it. On the second call, inspect the prompt at the model boundary: the opening symptom is present even though the latest question doesn't repeat it. In a shared environment, observe message counts and roles rather than dumping the text into logs.

**Key points**
- The client and advisor are built at startup; the window is read and the model prompt assembled per request.
- The conversation ID selects memory in the application, while the model receives messages.
- The user message is saved before the model call and assistant output after it; the turn isn't one atomic write.

## Protect the Conversation in Production

A fixed ID is the quickest way to demonstrate memory and the quickest way to leak it. The following class sends every operator's follow-up to the same window. Generating a new random ID inside `followUp(...)` would avoid the shared key but would also make every follow-up start with an empty history.

```java
package com.example.printers;

public final class SharedPrinterFollowUps {

    private final PrinterSupport support;

    public SharedPrinterFollowUps(PrinterSupport support) {
        this.support = support;
    }

    public String followUp(String question) {
        return support.followUp("printer-support", question); // Shared by all callers.
    }
}
```

Instead, create an ID when you open a thread, store who owns it, and reuse it after authorization. The boundary below takes the operator ID from a **trusted identity**, meaning an identity already established by authentication. The requested conversation ID may come from the caller. An ownership lookup must check the two together before the service can read or write memory.

```java
package com.example.printers;

import java.util.Objects;
import java.util.UUID;

public final class OwnedPrinterFollowUps {

    @FunctionalInterface
    public interface ConversationAccess {
        boolean canReadAndPost(UUID operatorId, UUID conversationId);
    }

    private final PrinterSupport support;
    private final ConversationAccess access;

    public OwnedPrinterFollowUps(PrinterSupport support, ConversationAccess access) {
        this.support = support;
        this.access = access;
    }

    public String followUp(UUID authenticatedOperatorId, UUID conversationId,
                           String question) {
        Objects.requireNonNull(authenticatedOperatorId, "authenticatedOperatorId");
        Objects.requireNonNull(conversationId, "conversationId");

        if (!access.canReadAndPost(authenticatedOperatorId, conversationId)) {
            throw new SecurityException("Conversation is not accessible");
        }

        return support.followUp(conversationId.toString(), question); // Use after authorization.
    }
}
```

Back `ConversationAccess` with your application's thread ownership records. Apply the same check to any operation that reads, writes, or deletes an existing thread. An unpredictable UUID makes an ID harder to guess; it doesn't prove the caller can use it.

Even authorized requests can interfere with each other. An operator can submit twice, or two browser tabs can send questions at nearly the same time. Each request may build its prompt from the same prior history. The second reply can finish first, and concurrent read–merge–save operations can overwrite updates if the repository doesn't coordinate them. A thread-safe map doesn't make the whole exchange atomic.

```mermaid
flowchart TD
    A["Two turns for one conversation"]
    A --> B["Dispatch both now"]
    B --> C["Both can read the same window"]
    C --> D["Replies can save out of order"]
    A --> E["Queue by conversation ID"]
    E --> F["Finish the first turn"]
    F --> G["Build the next prompt from updated memory"]
```
1. **Two turns for one conversation** arrive before either has completed. Both requests are authorized, but they share one history.
2. With **Dispatch both now**, **Both can read the same window** before either reply exists. Even if both writes are retained, the second model call may be missing context it needed.
3. **Replies can save out of order** because model calls can take different amounts of time. Completion order need not match submission order.
4. With **Queue by conversation ID**, you **Finish the first turn** before starting the second. You can then **Build the next prompt from updated memory**. Requests for other IDs can still proceed independently.

Ordering is a product decision. If the second turn must see the first reply, serialize the entire turn per ID, including the model call. An in-process queue only covers one application instance; with replicas, route work for the same conversation to the same worker or coordinate across instances. Bound the queue so one slow call can't pile up an unlimited number of requests. If sequential turns aren't worth that delay and complexity, reject an overlapping send and let the operator try again once the current turn finishes.

Design for failures between the two memory writes. A model timeout can leave the user message stored. Retrying the whole service method can add the same question again. A successful model response followed by a failed memory write creates a different ambiguity: the provider did the work, but the user may not receive the reply. If you need reliable retry behavior, give each submitted turn an application-level ID and record its status separately from the window. Don't hold a database transaction open while waiting for a remote model to respond.

Set a storage policy as well as a message limit. The in-memory repository loses its lists on restart and doesn't share them across replicas. For shared storage, add `org.springframework.ai:spring-ai-starter-model-chat-memory-repository-jdbc`, configure a data source, and provision the Spring AI repository schema for that database. A shared repository makes history available to other instances; it doesn't enforce turn ordering or delete abandoned threads. Define a retention rule and clear expired memory explicitly.

Watch input size under load. A **token** is a unit of text used by the model; a message can contain a few tokens or thousands. The 12-message window bounds neither the size of an individual message nor the total size of the model input. With a full window, this example can send 12 earlier messages plus the current system and user messages. Limit request size, track token use where available, and trim or change the context strategy before users hit the model's input limit.

**Key points**
- Generate one ID per thread and authorize ownership before using it.
- If turn order matters, coordinate from the memory read through the reply write.
- Treat timeouts and retries as partial-failure cases, not as clean rollbacks.
- Limit message size and conversation lifetime separately from window length.

## What Prompt Templates and Chat Memory Are NOT

```mermaid
flowchart TD
    A["What guarantee do you need?"] --> B["Recent context"]
    B --> C["Chat memory"]
    A --> D["Complete record"]
    D --> E["Transcript store"]
    A --> F["Verified fact"]
    F --> G["Authoritative data source"]
    A --> H["Guaranteed output shape"]
    H --> I["Application validation"]
```
1. **What guarantee do you need?** separates model input from application guarantees. The right mechanism depends on what must still be true when the model or storage fails.
2. **Recent context** goes to **Chat memory**. Its job is to supply enough earlier messages for references like “that printer” to make sense.
3. **Complete record** belongs in a **Transcript store**, which retains turns according to an explicit policy rather than dropping them as a model input window fills.
4. **Verified fact** comes from an **Authoritative data source**, such as the printer inventory. Repetition in a chat doesn't verify a fact.
5. **Guaranteed output shape** requires **Application validation**. Asking for two labeled lines is useful guidance, but the application must check the reply if another component depends on it.

### A Permanent Transcript

A **transcript** is a record of an exchange intended for later review. A memory window may keep only the end of an exchange, and it can contain an unanswered user message. Even a database-backed window can drop messages as new ones arrive. If operators need a visible history or your business needs a durable record, build that as a separate feature with its own retention and access rules.

### A Source of New Facts

If the model guessed the printer uses a particular sensor, that guess doesn't become true when the advisor sends it back on a later turn. Nor does the model learn a permanent fact because the conversation ID stays the same. The advisor resends selected messages; it doesn't train the model. Use a trusted inventory for the actual printer model and include that fact when the answer depends on it. For a one-shot task with all facts already present, skip memory altogether.

### A Security or Validation Boundary

A system message can ask the model not to speculate and to use two labeled lines. It can't guarantee either. If the reply is just displayed to the operator, a formatting mistake may be tolerable. If code consumes it, parse and validate it, and handle invalid replies explicitly. If the app can change printer settings, authorize and validate that action in application code regardless of what the model says.

**Key points**
- Memory supports the next request; it isn't a complete record.
- Earlier assistant messages can carry earlier mistakes.
- Prompt instructions guide behavior; application code enforces permissions and contracts.

## Putting It All Together

Run the opening report and follow-up with the same key. The point is not to get identical wording every time. It's to ensure the opening symptom is available when that follow-up is assembled and absent when a different thread starts. Verify the deterministic parts of the system first, then use the live demo to inspect a real model call.

```mermaid
flowchart LR
    A["Opening turn with key A"] --> B["Window for key A"]
    B --> C["Follow-up with key A"]
    C --> D["Prompt includes opening symptom"]
    E["First turn with key B"] --> F["Prompt has no history from key A"]
```
1. **Opening turn with key A** saves the opening user message and assistant reply in **Window for key A** when the call succeeds.
2. **Follow-up with key A** reads **Window for key A** before calling the model. The result is **Prompt includes opening symptom** even when the new question doesn't repeat it.
3. **First turn with key B** reads a different window. The result is **Prompt has no history from key A**, so another conversation doesn't inherit the Dock 3 report.

Test template rendering and window behavior without a provider call. The first test checks both message roles and proves that braces in a substituted value stay literal. The second uses a two-message window so one extra message makes eviction easy to see. It also shows that eviction happens by message, not by turn.

`src/test/java/com/example/printers/PrinterConversationTest.java`:

```java
package com.example.printers;

import java.util.List;

import org.junit.jupiter.api.Test;
import org.springframework.ai.chat.memory.MessageWindowChatMemory;
import org.springframework.ai.chat.messages.AssistantMessage;
import org.springframework.ai.chat.messages.Message;
import org.springframework.ai.chat.messages.SystemMessage;
import org.springframework.ai.chat.messages.UserMessage;
import org.springframework.ai.chat.prompt.Prompt;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PrinterConversationTest {

    @Test
    void rendersUserValuesWithoutChangingMessageRoles() {
        Prompt prompt = PrinterPrompts.opening(
                "Dock 3 thermal label printer", "Display shows {paper}");

        assertInstanceOf(SystemMessage.class, prompt.getInstructions().getFirst());
        UserMessage user = assertInstanceOf(
                UserMessage.class, prompt.getInstructions().getLast());

        assertEquals("""
                Printer profile: Dock 3 thermal label printer
                Reported symptom: Display shows {paper}
                """.strip(), user.getText().strip());
    }

    @Test
    void retainsRecentMessagesOnlyForTheirConversation() {
        var memory = MessageWindowChatMemory.builder().maxMessages(2).build();
        String dockThree = "dock-3-thread";
        String dockFour = "dock-4-thread";

        memory.add(dockThree, new UserMessage("Skips every third label"));
        memory.add(dockThree, new AssistantMessage("Check the label roll"));
        memory.add(dockThree, new UserMessage("What should I check next?"));

        assertEquals(List.of("Check the label roll", "What should I check next?"),
                memory.get(dockThree).stream().map(Message::getText).toList());
        assertTrue(memory.get(dockFour).isEmpty());
    }
}
```

```bash
mvn test
```

These tests don't establish that the model will diagnose the printer correctly. They establish which text the application constructs and which history it retains. If a live reply is poor, check the assembled prompt before rewriting the policy: a missing symptom points to key selection or eviction; a present symptom that the model ignores points to the prompt or model behavior. Those are different failures and need different fixes.

**Key points**
- Verify rendering, message roles, key isolation, and eviction without a live model.
- Inspect the model input before changing the prompt or enlarging the window.
- Add memory when follow-ups depend on prior turns, not as a default for every model call.
