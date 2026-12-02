# Persistent Chat Memory

You build a support assistant for an online store and demo it on a laptop. The user types "where is order 8812", the assistant answers, and three messages later it still remembers the order number without being told again. It feels like the model has a memory. The next morning a colleague opens the same chat, asks "and when will it arrive", and gets "Could you tell me the order number?" The conversation is gone. Nothing was deleted by hand; you simply restarted the application between the two sessions.

The model saw the order number in an earlier prompt, but the calls in this example do not carry context forward on their own. What looks like memory is your application rebuilding the prompt from earlier messages and resending them. That is separate from whether a provider logs requests, retains data, or offers an API that maintains conversation state.

Spring AI makes that easy inside one process. You wrap the `ChatClient` with a memory advisor, the advisor loads earlier messages, prepends them to the new one, and the model sees a conversation instead of a single sentence. The storage behind it, by default, is a map in the application heap. That map dies with the process, and the second instance of your service has its own copy.

The fix is not a bigger cache or a longer window. It is splitting one concept into two: a policy that decides how much history is resent, and a store that holds the history between calls. Spring AI already draws that line for you with two interfaces, `ChatMemory` and `ChatMemoryRepository`, and the persistent version is a configuration change, not a rewrite.

What changes in production is everything around that line: where the rows live, who owns a conversation id, what happens when two requests write the same conversation at once, and how the table grows.

**Persistent chat memory stores retained messages under a conversation identifier in durable storage. The advisor loads those messages to build the next prompt, and the window policy applies when new messages are added. Replicas can share history by using the same repository storage.**

## The Problem: A Window in the Heap

Before writing configuration, separate the two jobs. The first job is *policy*: given a conversation, produce the list of messages worth sending to the model. It must be bounded, because prompts cost tokens and context windows are finite. The second job is *storage*: put messages somewhere that outlives the request and is visible to every instance.

Spring AI models this with `ChatMemory` for policy and `ChatMemoryRepository` for storage.

```mermaid
classDiagram
    class ChatMemory {
        <<interface>>
        +add(conversationId, messages)
        +get(conversationId) List
        +clear(conversationId)
    }
    class MessageWindowChatMemory {
        -int maxMessages
    }
    class ChatMemoryRepository {
        <<interface>>
        +saveAll(conversationId, messages)
        +findByConversationId(conversationId) List
        +findConversationIds() List
        +deleteByConversationId(conversationId)
    }
    class JdbcChatMemoryRepository
    class InMemoryChatMemoryRepository
    ChatMemory <|.. MessageWindowChatMemory
    MessageWindowChatMemory --> ChatMemoryRepository
    ChatMemoryRepository <|.. JdbcChatMemoryRepository
    ChatMemoryRepository <|.. InMemoryChatMemoryRepository
```

1. `ChatMemory` is the interface your application and the advisor talk to. It has three operations: `add` a batch of messages to a conversation, `get` the messages of a conversation, and `clear` the conversation.
2. `MessageWindowChatMemory` is the built-in window policy. When adding messages, it trims the oldest eligible messages to fit the window, protecting system messages from ordinary eviction. Adding a new system message removes earlier system messages from memory. The `.defaultSystem(...)` instruction in this lesson is supplied by the client on each request.
3. `ChatMemoryRepository` is the storage interface. The window policy chooses the list to save; the repository replaces the stored history with that list and reconstructs messages from its stored representation. The JDBC representation does not preserve every field of every message type.
4. `JdbcChatMemoryRepository` implements it on top of a `DataSource`, one table, and plain SQL.
5. `InMemoryChatMemoryRepository` implements it with a map. It is the default when you configure nothing, and it is the reason the morning demo failed.
6. The arrow from `MessageWindowChatMemory` to `ChatMemoryRepository` is the seam: swapping the repository changes durability and sharing without touching the advisor or your service code.

This class layout is the whole lesson in one picture. Once you can name which side a bug lives on, diagnosis is quick: history truncated too early is a policy problem, history missing after a restart is a storage problem.

**Key points**

- Policy (`ChatMemory`) and storage (`ChatMemoryRepository`) are separate interfaces; do not conflate them.
- The default repository keeps messages in the heap of one process.
- The window trims messages, not tokens, so "20 messages" says nothing about prompt size.

## Wiring Persistent Memory into a ChatClient

For the auto-configured setup, add `spring-ai-starter-model-chat-memory-repository-jdbc` alongside the model starter, configure a `DataSource`, and attach the memory advisor to the client. For the PostgreSQL URL below, also put `org.postgresql:postgresql` on the runtime classpath.

Start with configuration. The schema flag matters: by default the starter only initialises schema on embedded databases, so on PostgreSQL you must ask for it.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/shop
    username: shop
    password: shop
  ai:
    chat:
      memory:
        repository:
          jdbc:
            initialize-schema: always   # embedded is the default, so PostgreSQL needs this
logging:
  level:
    org.springframework.jdbc.core.JdbcTemplate: debug
```

The wrong way to configure memory is to build it by hand and forget where it stores:

```java
package com.example.chat;

import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.ai.chat.memory.MessageWindowChatMemory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class EphemeralChatMemoryConfig {

    @Bean
    ChatMemory chatMemory() {
        return MessageWindowChatMemory.builder()
                .maxMessages(30)   // no repository set, so the default in-memory repository is used
                .build();
    }
}
```

This compiles, passes a single-instance test, and loses every conversation on deploy. With two replicas, a user whose second request lands on the other pod sees an empty history even without a restart.

The right way reuses the auto-configured repository and only changes the policy:

```java
package com.example.chat;

import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.ai.chat.memory.ChatMemoryRepository;
import org.springframework.ai.chat.memory.MessageWindowChatMemory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class PersistentChatMemoryConfig {

    @Bean
    ChatMemory chatMemory(ChatMemoryRepository repository) {
        return MessageWindowChatMemory.builder()
                .chatMemoryRepository(repository)   // JDBC repository created by the starter
                .maxMessages(30)
                .build();
    }
}
```

Spring AI’s chat-memory auto-configuration backs off when you supply a `ChatMemory` bean. The separate JDBC auto-configuration can still supply the `JdbcChatMemoryRepository` injected into this method. Now attach the advisor and pass the conversation id on every call:

```java
package com.example.chat;

import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.client.advisor.MessageChatMemoryAdvisor;
import org.springframework.ai.chat.memory.ChatMemory;
import org.springframework.stereotype.Service;

@Service
public class SupportChatService {

    private final ChatClient chatClient;

    SupportChatService(ChatClient.Builder builder, ChatMemory chatMemory) {
        this.chatClient = builder
                .defaultSystem("You are a support assistant for an online store. Answer in three sentences or fewer.")
                .defaultAdvisors(MessageChatMemoryAdvisor.builder(chatMemory).build())
                .build();
    }

    public String reply(String conversationId, String question) {
        if (conversationId == null || conversationId.isBlank()) {
            throw new IllegalArgumentException("conversationId is required");
        }
        return chatClient.prompt()
                .user(question)
                .advisors(a -> a.param(ChatMemory.CONVERSATION_ID, conversationId))
                .call()
                .content();
    }
}
```

Require authentication on `/api/chat`. For private, caller-local chats, use `Principal.getName()` only if authentication maps it to a stable, globally unique caller ID. Validate the client key before composing the repository key, and exclude `:` from the client key so the final delimiter unambiguously separates the two parts. This example budgets 36 characters for the combined key; if your identifiers do not fit, use an authorized lookup that returns a short internal key.

```java
package com.example.chat;

import java.security.Principal;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class SupportChatController {

    private final SupportChatService service;

    SupportChatController(SupportChatService service) {
        this.service = service;
    }

    @PostMapping("/api/chat")
    ChatResponse ask(@RequestBody ChatRequest request, Principal principal) {
        if (principal == null) {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        }

        String clientKey = request.conversationId();
        if (clientKey == null || !clientKey.matches("[A-Za-z0-9_-]+")) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid conversationId");
        }
        if (request.question() == null || request.question().isBlank()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Question is required");
        }

        String conversationId = principal.getName() + ":" + clientKey;
        if (conversationId.length() > 36) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Conversation key is too long");
        }
        return new ChatResponse(service.reply(conversationId, request.question()));
    }
}

record ChatRequest(String conversationId, String question) {}
record ChatResponse(String answer) {}
```

```mermaid
flowchart TD
    A["Authenticated HTTP POST /api/chat"] --> B["SupportChatController"]
    B --> C["SupportChatService.reply"]
    C --> D["ChatClient advisor chain"]
    D --> E["MessageChatMemoryAdvisor: before"]
    E -->|"Load history and save new user message"| F["ChatMemory → JDBC repository"]
    F --> G["PostgreSQL: spring_ai_chat_memory"]
    E -->|"After saving user message, proceed through chain with augmented prompt"| H["ChatModel"]
    H -->|"Response returns through chain"| I["MessageChatMemoryAdvisor: after"]
    I -->|"Save assistant output"| F
    I -->|"After saving assistant output"| J["Return response to controller"]
```

1. The controller receives an authenticated request, validates the client key, and derives a caller-scoped conversation ID.
2. The service passes that ID in the advisor context. Without an ID in the context, the memory advisor rejects the call.
3. The advisor loads the retained history through `ChatMemory` and the JDBC repository, then uses it to augment the prompt.
4. The advisor saves the new user message before proceeding through the chain to the model. Both the JDBC operations and the provider call communicate outside the application process in this setup.
5. On a successful response, the advisor saves the assistant output before returning through the chain to the controller.

**Key points**

- The starter creates the JDBC repository; declare your own `ChatMemory` bean only to change the window.
- `initialize-schema` defaults to embedded, so a PostgreSQL setup needs `always` or a migration script.
- The conversation id must be derived from the caller, never trusted from the request body.

## Under the Hood

Trace one successful synchronous turn with one user message and one assistant reply. The advisor loads the history once for the prompt, and each of its two message additions reads and replaces the retained list. That is three repository reads and two `saveAll` calls. The prompt also includes the current question and the client’s system instruction; it is not built solely from stored rows.

### Startup: what is built before the first request

At startup, `JdbcChatMemoryRepositoryAutoConfiguration` supplies the JDBC repository using the configured JDBC infrastructure. The separate `ChatMemoryAutoConfiguration` supplies a default `ChatMemory` only when no application bean of that type exists. If `initialize-schema` is `always`, the starter runs its platform schema script through a `ResourceDatabasePopulator` and creates the table `spring_ai_chat_memory` with columns `conversation_id`, `content`, `type` and `timestamp`, plus an index on `conversation_id` and `timestamp`. Your `MessageWindowChatMemory` is constructed once and holds the repository reference; it is stateless apart from `maxMessages`, so a singleton is correct.

### One turn, one call at a time

```mermaid
sequenceDiagram
    participant C as ChatClient advisor chain
    participant A as MessageChatMemoryAdvisor
    participant M as MessageWindowChatMemory
    participant R as JdbcChatMemoryRepository
    participant L as Downstream chain and ChatModel
    C->>A: request with conversation ID
    A->>M: get(id)
    M->>R: findByConversationId(id)
    R-->>M: stored messages
    M-->>A: stored messages without read-time trimming
    A->>A: augment prompt with history
    A->>M: add(id, new user message)
    M->>R: findByConversationId(id)
    R-->>M: stored messages
    M->>M: merge and trim
    M->>R: saveAll(id, retained list)
    R-->>M: replacement finished
    M-->>A: user message saved
    A->>L: proceed with augmented prompt
    L-->>A: model response
    A->>M: add(id, assistant output)
    M->>R: findByConversationId(id)
    R-->>M: stored messages
    M->>M: merge and trim
    M->>R: saveAll(id, retained list)
    R-->>M: replacement finished
    M-->>A: assistant output saved
    A-->>C: response
```

1. `ChatClient.prompt()` starts a fluent request specification. The request sent through the advisor chain carries the parameters set by `.advisors(...)` in its context.
2. The chain invokes advisors in their configured order. In its before step, `MessageChatMemoryAdvisor` resolves `ChatMemory.CONVERSATION_ID` from the context. It throws `IllegalArgumentException` if the ID is missing.
3. `MessageWindowChatMemory.get` delegates to `findByConversationId`. The JDBC repository reads rows ordered by `timestamp` and reconstructs messages using the stored `type`. The window policy does not trim on this read.
4. The advisor uses the loaded history to augment the prompt, then calls `ChatMemory.add` with the new user message, not the augmented prompt.
5. `MessageWindowChatMemory.add` re-reads the stored list, merges the new message, applies the window policy, and calls `saveAll`. For this nonempty list, `JdbcChatMemoryRepository.saveAll` deletes the existing rows and batch-inserts the retained rows in one transaction. A concurrent PostgreSQL reader does not see the uncommitted intermediate delete, but the earlier read is not made atomic with the replacement.
6. The advisor proceeds through the chain with the augmented prompt. The synchronous call waits for the model response; `.stream()` is a separate reactive path.
7. After a successful response, the advisor adds the assistant output. This triggers another read, merge, trim, and transactional replacement. If inference fails after the first write, the user message can remain without an assistant reply.
8. The advisor returns the response through the chain, and the controller sends it to the client.

### The write path and its SQL

The delete-then-insert shape has a consequence worth seeing in the database. After three turns with a window of 30, the table holds six rows for that conversation, not an append-only log:

```sql
SELECT conversation_id, type, "timestamp", left(content, 40) AS preview
FROM spring_ai_chat_memory
WHERE conversation_id = 'alice:cart-42'
ORDER BY "timestamp";
```

Each `add` rewrites the retained list, so a successful turn normally rewrites it once for the user message and once for the assistant reply. Measure that cost with conversations near the configured limit. For example, if two user-message additions both read the same four rows and then replace them in succession, the second replacement can omit the first request’s user message because it was built from the older snapshot.

The default schema stores text content and the message type. Richer message data, such as tool calls, does not have a column in that default table.

### See It Yourself

Set `logging.level.org.springframework.jdbc.core.JdbcTemplate=debug` and send one message to see the delete and batch insert SQL operations. Do not expect bound parameter values at that log level. To observe eviction, fill the window, add another eligible message, and inspect the list before and after trimming in `MessageWindowChatMemory.add`. To confirm sharing, send a turn through one instance, then query the table directly with the SQL above; the rows are there before the next request, which is exactly the property the in-memory repository lacks.

**Key points**

- An ordinary successful synchronous turn makes three history reads, one model call, and two delete-plus-insert replacements.
- Each `add` receives only the new message or messages for that phase but rewrites the retained list.
- The advisor rejects a request whose context lacks `ChatMemory.CONVERSATION_ID`.

## Production Concerns and Pitfalls

The first production failure is usually the window measured in messages rather than tokens. A full window of thirty messages at two thousand tokens each contributes 60,000 history tokens, before counting the current question or system instructions. With a fixed window and comparable message lengths, cumulative input usage grows roughly linearly once the window fills. Replaying the entire growing transcript can make cumulative input usage grow quadratically. Measure prompt tokens from the model response, and choose the window from that number, not from a count of turns.

The second is concurrency. Overlapping read-modify-write operations can lose updates when a replacement uses a stale snapshot. Even if both replies survive in storage, neither model call necessarily saw the other turn. For strict turn ordering, serialize the whole turn per conversation across replicas, for example with a queue that processes each conversation key sequentially. A JVM-local lock is sufficient only if all work for that key is confined to that process.

The third is ownership. A conversation id is an access-control subject. If it arrives from the client without a check against the authenticated user, one customer can read another's order history by changing a string. For private, caller-local chats, derive the memory key from a stable authenticated identity and a validated local key using an unambiguous encoding. For shared or revocable access, authorize the requested conversation and resolve its internal key before invoking the advisor.

The fourth is schema management. `initialize-schema: always` is convenient locally and hostile in production: it runs at startup on every instance, and it competes with Flyway or Liquibase. Keep the shipped script for development, switch to `never` in production, and apply the same DDL from your migration tool.

Retention and deletion deserve an owner. Conversations contain personal data. `ChatMemory.clear(conversationId)` deletes the current memory rows, but there is no automatic age-based retention policy, and a late write can recreate the rows. Track conversation activity explicitly for inactivity-based deletion. If retention depends on original message age, preserve that time separately instead of using timestamps assigned when the JDBC window is rewritten. Note the table is a working set, not a record of what happened, so if compliance needs the full transcript, write it somewhere else.

```mermaid
stateDiagram-v2
    [*] --> Empty
    Empty --> HasHistory: first message saved
    HasHistory --> HasHistory: add merges and trims as needed
    HasHistory --> Empty: clear deletes current rows
```

1. An unused ID starts with no stored history. The advisor saves the incoming user message before inference and adds the assistant output separately on success.
2. Each addition merges messages, trims eligible messages as needed, and replaces the stored list. Evicted messages are not archived, and subsequent additions may trim the list again.
3. `clear` calls `deleteByConversationId`. In the absence of a late write, the next use of the same authorized ID starts with no previous history.

Streaming adds one more edge. The advisor saves the user message before inference and saves the aggregated assistant output on completion. If a disconnect cancels the server-side stream before completion, a retry can find the earlier user message without an assistant reply. If the server completed the stream despite the disconnect, the reply may already be stored. Test that path explicitly, because it is the one users hit when they background the app.

| Aspect | In-memory repository | JDBC repository |
| --- | --- | --- |
| Survives restart | No | Yes |
| Shared by replicas | No | Yes |
| Extra infrastructure | None | A database and a table |
| Failure mode | Silent loss | Slow queries, lock waits |

**Key points**

- The window is a message count; budget prompt tokens separately.
- Concurrent writes can lose updates; serialize turns across replicas when strict ordering matters, or detect and handle conflicts explicitly.
- Manage the schema with migrations and base deletion on retention data that represents the product’s policy.

## What Persistent Chat Memory Is NOT

### Not the model remembering

This example does not use provider-managed conversation state. The application fetches retained messages and includes them in the prompt. Resent history counts toward the request’s input context; its billing depends on the provider’s pricing and caching behavior.

### Not an audit log

Because `saveAll` deletes and reinserts only the retained window, the table is a working set. Messages evicted by the window are gone. If you need to recover exactly what the agent said last March, capture the transcript separately from the memory window and retain it for the required period.

### Not semantic recall

A message-count window may still contain a detail from three weeks ago if there have been few turns. Once the detail is evicted, increasing the window does not restore it. Retrieve it from an authorized source that still has it: use structured lookup for an exact order identifier or similarity search when the user describes a past exchange in different words.

```mermaid
flowchart TD
    Q["What does the feature need"] --> A["Recent turns in prompt"]
    Q --> B["Exact transcript for the required retention period"]
    Q --> C["Find a detail outside the retained window"]
    A --> M["ChatMemory with repository"]
    B --> L["Separate transcript store"]
    C --> V["Search an authorized historical source"]
```

1. Start from the requirement, not from the class name.
2. Use `ChatMemory` with the JDBC repository for recent context that survives a restart.
3. Capture exact transcripts separately and retain them for the period the product or applicable policy requires.
4. Retrieve details outside the window from a source that still has them. Similarity search is one option when users paraphrase.
5. These paths can coexist. They serve different purposes and do not have to be implemented as three relational tables.

**Key points**

- Memory resends text; it does not give the model state.
- The default table is a working set, not a history archive.
- Long-range recall is retrieval, not a larger window.

## Putting It All Together

For the auto-configured setup, use a `DataSource`, the JDBC memory starter, a memory advisor on the client, and an authorized conversation ID. The default `ChatMemory` can use the JDBC repository; declare your own bean if you want a custom window such as 30 messages. Everything else is operations.

```mermaid
flowchart LR
    P1["Pod 1"] --> DB["PostgreSQL"]
    P2["Pod 2"] --> DB
    DB --> T["spring_ai_chat_memory"]
```

1. Both pods connect to the same database; a request can land on either one.
2. Each pod holds its own `MessageWindowChatMemory`, which is safe because the window is derived from stored rows, not from process state.
3. Both pods read the same backing table. Reads taken at different times can see different committed versions, and sharing the table does not serialize turns.
4. A third pod using the same database, schema, and key derivation can load the same retained history. A third pod using an in-memory repository starts with its own empty map.
5. Scale the database and its connections instead, and watch the write path: every turn rewrites the conversation.

Work through it once in this order: confirm the table exists after startup, send two turns and query the rows, restart the application and confirm the third turn still sees them, then run two requests at once and decide whether the lost update matters for your product. When all four behave as you expect, the memory is persistent by evidence, not by configuration.

**Key points**

- Durable memory is a configuration change (JDBC starter, DataSource, schema), but running it well is an operational job: schema migrations, retention, concurrency and key ownership.
- The window is a policy decision with a token bill attached.
- Verify persistence with a restart and a second instance, not with a unit test.
