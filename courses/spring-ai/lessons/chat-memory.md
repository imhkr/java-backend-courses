# Chat Memory

Your support assistant helps Priya choose `violet-17` as the queue for a test deployment. Then Priya asks, “Which queue did I choose?” The assistant asks her to provide the queue name again. Both HTTP requests succeeded. The second one simply arrived without the first exchange.

The model answers from a *prompt*: the messages and instructions sent for that call. In this application, a new request starts a new prompt. The fact that both requests came from the same browser tab does not put the earlier messages into the second prompt.

You could have the browser send the entire transcript on every request. That makes the browser responsible for supplying the history, lets a caller rewrite it, and sends more text as the conversation grows. For this support assistant, you only need enough recent context to resolve references like “that queue.”

Instead, the server keeps a short list of messages under a conversation ID, a key that identifies one conversation. When Priya asks a follow-up, the server loads the list and includes it in the new prompt. When another user asks the same question in a different conversation, the server loads a different list.

**Chat memory is an application-managed selection of earlier messages that you include in a new model call to give it conversational context.**

## Decide What to Remember

A *turn* in this lesson is one user message and the assistant reply to it. Each message carries a role: `user` is what the caller said, and `assistant` is what the model replied. Keep those roles when you replay a turn. If the assistant previously suggested `violet-17` and the user rejected it, flattening both messages into an unlabeled paragraph makes it harder for the model to tell who proposed what.

Spring AI separates the retention policy from the storage. `ChatMemory` is the interface your application uses to add, read, or clear remembered messages. `MessageWindowChatMemory` implements a *window*, a policy that keeps recent messages and drops older ones as new messages arrive. `ChatMemoryRepository` is the storage interface underneath it. The `InMemoryChatMemoryRepository` used here holds each conversation’s list inside the running Java process.

```mermaid
flowchart TD
    First["First turn"] --> Window["Window for conversation A"]
    Window --> Prompt["Follow-up prompt"]
    Question["New question for conversation A"] --> Prompt
    Prompt --> Model["Model call"]
```
1. **First turn** supplies the user message and assistant reply to the **Window for conversation A**. The window retains them under A’s key.
2. The **Window for conversation A** supplies earlier messages to the **Follow-up prompt**. The model needs those messages to know what A discussed.
3. **New question for conversation A** goes into the same **Follow-up prompt** as the current user message. It does not replace the earlier messages.
4. The **Follow-up prompt** goes to the **Model call**. The model receives the included messages, not access to the window or its repository.

The example uses a six-message window. For ordinary user and assistant messages, six can hold three complete turns *after* a reply is saved. The unit is a message, not a turn. Save the next user message and the oldest user message can be evicted while its reply remains. If your product must retain complete pairs, a message-count window does not enforce that rule.

A message count is not a token budget either. A *token* is a unit a model uses to measure input and output text. One pasted incident report can use more tokens than six brief questions. A six-message window limits how many ordinary messages remain in storage per conversation. It does not guarantee that the assembled prompt fits the model’s input limit, or that it meets your cost target.

A system message carries application instructions rather than something the user or assistant said. The window gives stored system messages special treatment during eviction. In this lesson, keep application instructions in the prompt configuration rather than treating them as something the conversation must remember. The advisor records the user message and assistant replies; it does not save every instruction you put in a prompt.

**Key points**
- Keep the roles of recalled messages intact.
- The window decides what to keep; the repository decides where it lives.
- A message count is neither a turn count nor a token budget.

## Build a Two-Turn Endpoint

An *advisor* is a component that can process a chat request before delegating the call and inspect the response on the way back. `MessageChatMemoryAdvisor` uses those two points to insert remembered messages and record new ones. Register it once on the `ChatClient`, the Spring AI API your controller uses to build and execute a prompt. Supply the conversation ID on each request.

This example is a local Spring MVC application with one OpenAI chat model. It binds to the loopback address so you can try it from your own machine. It has no authentication and no conversation ownership check. Do not publish it through a proxy or deploy it as a shared service.

```mermaid
flowchart LR
    Repo["In-memory repository"] --> Window["Six-message window"]
    Window --> Advisor["Memory advisor"]
    Advisor --> Client["Chat client"]
    Client --> Controller["Local controller"]
    Model["OpenAI chat model"] --> Client
```
1. **In-memory repository** is supplied to the **Six-message window** so the window has somewhere to read and save each list.
2. **Six-message window** is supplied to the **Memory advisor** so the advisor uses that retention policy for every call.
3. **Memory advisor** is registered on the **Chat client** so controllers do not have to load and append history themselves.
4. **Chat client** is injected into the **Local controller**, which selects a conversation key for each HTTP request.
5. **OpenAI chat model** is also supplied to the **Chat client**, through the auto-configured builder, so the client has a model to call after preparing the prompt.

Use this `pom.xml`. The Spring Boot parent manages Boot dependencies, and the Spring AI bill of materials, or BOM, manages the versions of the Spring AI dependencies.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>chat-memory-lesson</artifactId>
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
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-starter-model-openai</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc-test</artifactId>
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

Put the configuration in `src/main/resources/application.yml`. Supply `OPENAI_API_KEY` through the environment rather than committing a credential.

```yaml
server:
  address: 127.0.0.1
spring:
  ai:
    openai:
      api-key: ${OPENAI_API_KEY}
```

Place the application and the other main classes in `src/main/java/com/example/chatmemory`. The application creates one repository, one memory policy, and one chat client. It does not create a new client or repository for each conversation.

```java
package com.example.chatmemory;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.client.advisor.MessageChatMemoryAdvisor;
import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.ai.chat.memory.ChatMemoryRepository;
import org.springframework.ai.chat.memory.InMemoryChatMemoryRepository;
import org.springframework.ai.chat.memory.MessageWindowChatMemory;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class MemoryApplication {

    public static void main(String[] args) {
        SpringApplication.run(MemoryApplication.class, args);
    }

    @Bean
    ChatMemoryRepository conversationRepository() {
        return new InMemoryChatMemoryRepository();
    }

    @Bean
    ChatMemory chatMemory(ChatMemoryRepository conversationRepository) {
        return MessageWindowChatMemory.builder()
                .chatMemoryRepository(conversationRepository)
                .maxMessages(6)
                .build();
    }

    @Bean
    ChatClient conversationClient(ChatClient.Builder builder, ChatMemory chatMemory) {
        return builder
                .defaultAdvisors(MessageChatMemoryAdvisor.builder(chatMemory).build())
                .build();
    }
}
```

A thread ID in this example identifies a conversation; it is not a Java execution thread. The controller accepts it as a UUID and derives the same key for both sending a message and clearing memory. The `LocalTurnGate`, defined later in the lesson, prevents a send and a reset for the same key from overlapping in this process.

```java
package com.example.chatmemory;

import java.util.UUID;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/conversations")
public class LocalConversationController {

    private final ChatClient chatClient;
    private final ChatMemory chatMemory;
    private final LocalTurnGate turnGate;

    public LocalConversationController(
            ChatClient conversationClient, ChatMemory chatMemory, LocalTurnGate turnGate) {
        this.chatClient = conversationClient;
        this.chatMemory = chatMemory;
        this.turnGate = turnGate;
    }

    @PostMapping("/{threadId}/messages")
    public Reply send(@PathVariable("threadId") UUID threadId, @RequestBody Question question) {
        String text = question.text();
        if (text == null || text.isBlank() || text.length() > 4_000) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid message length");
        }

        String key = memoryKey(threadId);
        return this.turnGate.run(key, () -> {
            String answer = this.chatClient.prompt()
                    .user(text)
                    .advisors(spec -> spec.param(ChatMemory.CONVERSATION_ID, key)) // Set the key per request.
                    .call()
                    .content();
            return new Reply(answer);
        });
    }

    @DeleteMapping("/{threadId}/memory")
    public ResponseEntity<Void> clear(@PathVariable("threadId") UUID threadId) {
        String key = memoryKey(threadId);
        return this.turnGate.run(key, () -> {
            this.chatMemory.clear(key);
            return ResponseEntity.noContent().build();
        });
    }

    private static String memoryKey(UUID threadId) {
        return "local:" + threadId;
    }

    public record Question(String text) {
    }

    public record Reply(String text) {
    }
}
```

The length check caps the Java string length of the new message. It does not cap the HTTP request body before decoding, the history already stored, or the tokens in the final model request. Those are separate limits. Start with this check for the local exercise; do not substitute it for a production input budget.

**Key points**
- Register the memory advisor on the client and set `ChatMemory.CONVERSATION_ID` on every call.
- Use the same key for a conversation’s follow-ups and reset.
- A UUID in a URL selects a conversation; it does not grant access to it.

## Under the Hood

At startup, Spring creates the application’s repository, window, and client. The window holds the retention limit and a reference to the repository. The client has a reference to its default advisor, and the advisor has a reference to `ChatMemory`. None of this wiring assigns a conversation ID. The ID is request data, supplied later by the controller.

An advisor chain runs the registered advisors in order and eventually invokes the model. On the synchronous path, `CallAdvisor` is the interface for an advisor and `CallAdvisorChain` is how it delegates to the next step. Delegation matters: the memory advisor changes the request passed down the chain, then reads the response returned through it. It does not call the provider directly.

```mermaid
sequenceDiagram
    participant Mvc as MVC controller
    participant Client as ChatClient
    participant Adv as Memory advisor
    participant Win as Window
    participant Repo as Repository
    participant Chain as Downstream call chain
    participant Model as Chat model
    Mvc->>Client: call().content()
    Client->>Adv: Dispatch ChatClientRequest through the chain
    Adv->>Win: Get remembered messages
    Win->>Repo: Read stored list
    Repo-->>Win: Return list
    Win-->>Adv: Return prior messages
    Adv->>Win: Add current user message
    Win->>Repo: Read and replace list
    Adv->>Chain: nextCall with expanded request
    Chain->>Model: call with expanded prompt
    Model-->>Chain: Return ChatResponse
    Chain-->>Adv: Return ChatClientResponse
    Adv->>Win: Add assistant messages
    Win->>Repo: Read and replace list
    Adv-->>Client: Return response through the chain
    Client-->>Mvc: Return extracted answer text
```
1. **MVC**, the HTTP controller layer, runs `call().content()`. The `ChatClient` enters the synchronous chain with a `ChatClientRequest` carrying a `Prompt` and a context map. The map contains the conversation ID; it is not itself a message sent to the model.
2. **Advisor**, the `MessageChatMemoryAdvisor`, reads that ID and calls **Window** through `ChatMemory.get`. It needs the old messages before it can build the follow-up prompt.
3. **Window**, the `MessageWindowChatMemory`, calls `findByConversationId` on **Repo**, its `ChatMemoryRepository`.
4. **Repo** looks up the ID in its in-memory map and returns the stored list, or an empty list if the conversation has no entry.
5. **Window** returns the prior messages to **Advisor**. The advisor builds a request whose prompt includes those messages and the current prompt messages. The current question is included as the new user message, not loaded from storage.
6. **Advisor** calls `ChatMemory.add` on **Window** with the current user message before continuing the chain. The fact that this write comes before the provider call affects what a retry will see.
7. **Window** reads the current list from **Repo**, combines it with the new message, applies the retention policy, and calls `saveAll` to replace the list for that ID.
8. **Advisor** delegates with `CallAdvisorChain.nextCall`. The downstream chain reaches **Model**, which receives the expanded prompt through `ChatModel.call(Prompt)`. The OpenAI model adapter translates that prompt into a provider request.
9. **Model** returns a `ChatResponse`. The chain returns it to **Advisor** as part of a `ChatClientResponse`, which also carries request context.
10. **Advisor** takes the assistant output messages from the response and adds them to **Window** under the conversation ID. That makes the replies available to later requests.
11. **Window** again reads and replaces the list in **Repo**, applying eviction to the combined messages. The prompt already sent to the model does not change when this list changes.
12. **Advisor** returns the response through the chain. The client extracts the answer text, and **MVC** returns it in the controller’s `Reply`.

Notice the two different lists. The advisor builds a list for *this call*. The window maintains a list for *later calls*. If the window already holds six ordinary messages, the advisor can build a prompt with those six plus the new question. Adding the question then evicts an older message from storage, but that message is still in the prompt being sent. This is why setting `maxMessages(6)` does not mean “at most six messages in the provider request.”

The in-memory repository uses a `ConcurrentHashMap` keyed by conversation ID. It supports concurrent individual map operations. An update by `MessageWindowChatMemory` still consists of a read, list processing, and a replacement. Two updates can read the same old list and each save a replacement, with one replacement overwriting the other. The map cannot make the whole operation atomic.

In this blocking MVC example, the memory operations and the wait for the model call occupy the calling request thread. There is no separate application task that commits memory after the HTTP response. If the downstream call throws before returning, the advisor does not reach its normal response handling, but the current user message has already been stored. A slow provider therefore costs request capacity; a failed provider call can also leave a user message with no matching reply.

### See It Yourself

Set breakpoints in `MessageChatMemoryAdvisor.before` and `MessageChatMemoryAdvisor.after`, and another in `InMemoryChatMemoryRepository.saveAll`. The advisor inherits `adviseCall` from `BaseAdvisor`, which calls `before`, then `nextCall`, then `after`. Send the first and second requests from the final section. On the first request, look for a save with a user message before the model call and a save with an assistant reply after it. On the second request, inspect the request that `before` returns, which is the request passed to `nextCall`: the earlier exchange should be present as distinct messages. Use test text; you do not need to enable full prompt logging.

To verify eviction without a provider call, put this test in `src/test/java/com/example/chatmemory/MessageWindowExampleTest.java`. Run `mvn test`. The test uses a smaller window to make the message boundary visible.

```java
package com.example.chatmemory;

import java.util.List;

import org.junit.jupiter.api.Test;
import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.ai.chat.memory.InMemoryChatMemoryRepository;
import org.springframework.ai.chat.memory.MessageWindowChatMemory;
import org.springframework.ai.chat.messages.AssistantMessage;
import org.springframework.ai.chat.messages.UserMessage;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class MessageWindowExampleTest {

    @Test
    void evictsMessagesWithoutMixingConversations() {
        ChatMemory memory = MessageWindowChatMemory.builder()
                .chatMemoryRepository(new InMemoryChatMemoryRepository())
                .maxMessages(3)
                .build();

        var firstQuestion = new UserMessage("The queue is violet-17.");
        var firstReply = new AssistantMessage("Noted.");
        var followUp = new UserMessage("Which queue did I choose?");
        var followUpReply = new AssistantMessage("violet-17.");
        var otherQuestion = new UserMessage("The queue is amber-42.");

        memory.add("alpha", firstQuestion);
        memory.add("alpha", firstReply);
        memory.add("beta", otherQuestion);
        memory.add("alpha", followUp);
        memory.add("alpha", followUpReply);

        assertEquals(List.of(firstReply, followUp, followUpReply), memory.get("alpha")); // One message is evicted.
        assertEquals(List.of(otherQuestion), memory.get("beta"));

        memory.clear("alpha");

        assertTrue(memory.get("alpha").isEmpty());
        assertEquals(List.of(otherQuestion), memory.get("beta"));
    }
}
```

**Key points**
- The advisor reads history, builds the prompt, saves the user message, calls downstream, then saves the assistant output.
- The prompt for the current call and the stored window for the next call have different boundaries.
- A thread-safe map does not make a turn atomic, and a failed model call does not undo a memory write.

## Keep Conversations Isolated and Ordered

The most expensive mistake is also the easiest to type: using a constant key. The class below compiles and the assistant can answer follow-ups. A one-user test may pass. Add a second user and their prompt can receive messages from the first user’s conversation.

```java
package com.example.chatmemory;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.memory.ChatMemory;

public final class SharedConversationClient {

    private final ChatClient chatClient;

    public SharedConversationClient(ChatClient chatClient) {
        this.chatClient = chatClient;
    }

    public String answer(String question) {
        return this.chatClient.prompt()
                .user(question)
                .advisors(spec -> spec.param(ChatMemory.CONVERSATION_ID, "support")) // Wrong: one key for everyone.
                .call()
                .content();
    }
}
```

The local controller fixes the shared-key mistake by using a distinct key per thread. A shared deployment needs an additional step: authenticate the caller, meaning establish who they are, and authorize the action, meaning verify that they may use the selected conversation. Resolve the incoming thread ID against your application’s ownership records before deriving the key. If you serve multiple organizations, include the organization boundary in that lookup. Do the same check when clearing history. A client’s knowledge of a thread ID is not evidence of ownership.

```mermaid
flowchart TD
    Request["Send or reset"] --> Ownership["Check conversation access"]
    Ownership -->|Denied| Deny["Reject request"]
    Ownership -->|Allowed| Key["Derive memory key"]
    Key --> Gate["Try turn gate"]
    Gate -->|Busy| Conflict["Return conflict"]
    Gate -->|Acquired| Action["Run send or reset"]
```
1. **Send or reset** goes to **Check conversation access** in a shared service. Both actions touch the same private state, so both require the check.
2. The **Denied** branch goes to **Reject request** before reading or modifying chat memory.
3. The **Allowed** branch goes to **Derive memory key**. Use the conversation resolved by the server, not a raw repository key supplied by the caller.
4. **Derive memory key** leads to **Try turn gate**, which checks whether another operation already occupies the lane for that key.
5. The **Busy** branch goes to **Return conflict** rather than starting a second operation or waiting in an unbounded queue.
6. The **Acquired** branch goes to **Run send or reset**. The operation holds the lane until it has finished, then releases it even if it fails.

Why guard the whole turn? Suppose two requests for one conversation enter together. The first saves “Use `violet-17`” and waits for the model. The second reads that message but not its reply, then asks, “What did you decide?” If the second reply arrives first, the window can contain two user messages followed by the replies in reverse order. Locking only the individual saves would not fix either the incomplete prompt or the reply order. A reset can race as well: clearing during a call can let a late reply create a new entry after the clear.

The local fix assigns each key to one of 64 lanes. A *lane* is a lock shared by keys that hash to the same slot. `tryLock()` admits a request immediately or rejects it; it does not park a servlet thread waiting for a busy conversation. Hold the lock around the complete `call().content()` or the complete `clear`, as the controller does.

```java
package com.example.chatmemory;

import java.util.List;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;
import java.util.stream.IntStream;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

@Component
public final class LocalTurnGate {

    private final List<ReentrantLock> lanes = IntStream.range(0, 64)
            .mapToObj(index -> new ReentrantLock())
            .toList();

    public <Result> Result run(String key, Supplier<Result> action) {
        int slot = Math.floorMod(key.hashCode(), this.lanes.size());
        ReentrantLock lane = this.lanes.get(slot);
        if (!lane.tryLock()) { // Reject rather than overlap or queue.
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Conversation lane is busy");
        }

        try {
            return action.get();
        }
        finally {
            lane.unlock();
        }
    }
}
```

This design bounds the number of lock objects, not just the number of active turns. It trades some capacity for that bound: unrelated keys can share a lane and receive a conflict. A slow provider holds the lane longer. Use this approach for a single process when overlap is uncommon and rejection is acceptable. It is not suitable when every submission must be queued and processed in order, or when requests for one conversation may run on different application instances. In those cases, coordinate ordering outside a single process.

Consider failure separately from overlap. An HTTP timeout does not tell the caller whether a turn was stored or whether a provider processed it. A blind retry can append the same user message twice. If your workflow needs safe resubmission, give each submitted turn its own application-level ID and track the outcome of that submission. The conversation ID groups turns; it cannot distinguish a retry from a new message.

Finally, six messages per conversation does not limit the number of conversations. A client can start new threads faster than old ones are cleared. Set a lifetime and a total resource budget for memory before taking open traffic. The in-memory repository in this example loses its lists on restart, and separate application instances have separate lists. Changing where those lists are stored does not, by itself, solve ownership, ordering, or cleanup.

**Key points**
- Authorize the conversation before reading, writing, or clearing its memory.
- Serialize the whole turn when later prompts must see completed earlier turns.
- A local gate protects one process; a per-conversation window does not bound total storage.
- Distinguish conversation identity from turn identity before adding retries.

## What Chat Memory Is NOT

These three requirements can sound like “remember this,” but they call for different components. Start by asking what must still be available after a message leaves the window.

```mermaid
flowchart TD
    Need["What must be available?"] --> Recent["Recent conversational context"]
    Need --> Record["Complete conversation record"]
    Need --> Facts["Facts from source documents"]
    Recent --> Memory["Chat memory"]
    Record --> Transcript["Transcript store"]
    Facts --> Search["Document search"]
```
1. **What must be available?** is the design question. Answer it before choosing the thing that stores or supplies information.
2. **Recent conversational context** goes to **Chat memory** when you need earlier messages to interpret a follow-up like “Which queue?”
3. **Complete conversation record** goes to a **Transcript store** when people need to review what was said even after it leaves the prompt window.
4. **Facts from source documents** go to **Document search** when the information should come from a runbook or another maintained source, not from what the assistant happened to say earlier.

### Not a Transcript

A transcript is the complete conversation record your product chooses to keep. The window deliberately discards messages, and a model failure can leave a user message without a reply. Store a transcript separately if people need to inspect past exchanges. Decide separately whether clearing prompt memory also triggers deletion anywhere else. `ChatMemory.clear` only clears the selected memory; it does not remove an application transcript, request logs, or data already sent to a provider.

### Not Document Search

Chat memory can replay that Priya chose `violet-17`. It cannot tell you whether `violet-17` still exists or whether it is approved for production. Ask an authoritative source for current facts. A remembered assistant reply can be useful context, but replaying it does not make it true or current.

### Not Model Training

Training changes the model’s learned parameters. Chat memory changes the input to one call. A fresh conversation does not inherit what another conversation told the model through this application. The reverse is also important: after clearing memory, the model might still guess the same answer from clues or prior general knowledge. Inspect the prompt to establish what memory supplied; do not infer it from a single answer.

**Key points**
- Keep complete records separately from context selected for the next prompt.
- Use authoritative sources for facts that need to be current.
- Chat memory changes a request, not the model’s learned parameters.

## Putting It All Together

Start by testing the behavior you can prove without a model: eviction, isolation, and clearing the correct key. Then run the application and send two turns to one conversation. Ask the same follow-up in a second conversation, and ask it again in the first after clearing. These requests distinguish “the answer looked right” from “the right messages were supplied.”

```mermaid
flowchart LR
    First["A1: Supply queue name"] --> Follow["A2: Ask for queue"]
    Follow --> Other["B1: Ask for queue"]
    Other --> Clear["A: Clear memory"]
    Clear --> Again["A3: Ask again"]
```
1. **A1: Supply queue name** sends the queue name in conversation A and gives its memory a first exchange to retain.
2. **A2: Ask for queue** uses A’s key again. Its prompt should have the earlier messages as well as the follow-up.
3. **B1: Ask for queue** uses a different key. B’s prompt should contain no messages from A; the arrow shows test order, not a transfer of history.
4. **A: Clear memory** deletes the list stored under A’s key. It does not touch B’s list.
5. **A3: Ask again** reuses A’s key. Its prompt should have the new question but none of A’s pre-reset messages.

With Java 25 and Maven installed and `OPENAI_API_KEY` available to the application, run these commands from the project directory:

```bash
mvn test
mvn spring-boot:run
```

In a second terminal, send the requests. Use synthetic text because the provider receives both the current question and the remembered messages included with it.

```bash
base=http://127.0.0.1:8080/conversations
thread_alpha=00000000-0000-0000-0000-000000000041
thread_beta=00000000-0000-0000-0000-000000000042

curl -fsS "$base/$thread_alpha/messages" \
  -H 'Content-Type: application/json' \
  -d '{"text":"For this test deployment, I chose queue violet-17."}'

curl -fsS "$base/$thread_alpha/messages" \
  -H 'Content-Type: application/json' \
  -d '{"text":"Which queue did I choose?"}'

curl -fsS "$base/$thread_beta/messages" \
  -H 'Content-Type: application/json' \
  -d '{"text":"Which queue did I choose?"}'

curl -fsS -X DELETE "$base/$thread_alpha/memory"

curl -fsS "$base/$thread_alpha/messages" \
  -H 'Content-Type: application/json' \
  -d '{"text":"Which queue did I choose?"}'
```

A useful answer to A’s first follow-up names `violet-17`. Do not make exact generated text the assertion. If A does not recall the queue, inspect the conversation ID and the expanded prompt before changing the window size. If B appears to recall it, inspect B’s prompt before concluding that memory leaked. The storage test proves isolation for the keys it uses; the debugger can show whether the controller and advisor use the intended keys on real HTTP requests.

Use a small in-memory window when a recent reference is enough and losing the context on restart is acceptable. Before moving this example to a shared service, decide who can access each conversation, how turns are ordered, how much input you can afford to send, and when remembered messages expire. Increasing the window answers none of those questions.

**Key points**
- Verify that follow-ups, different conversations, and resets build the expected prompts.
- Test storage behavior without a model; inspect live prompts without asserting exact answer text.
- Keep the smallest window that supports the follow-ups your users actually make.
