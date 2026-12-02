# Streaming Responses

A support engineer asks your Spring application to explain why a shipment missed its delivery window. The model starts generating an answer, but your endpoint returns one `String`. The engineer sees a spinner until the last word is ready.

That spinner tells the engineer nothing about whether the request succeeded. They click Submit again. Now two requests are generating substantially the same answer, and the application may pay for both.

Change the endpoint to send pieces of the answer as they arrive. The engineer can read the opening sentence while the model is still writing the rest. The total generation time might not improve, but the time until the engineer has something useful to read can.

The trade-off appears when the provider fails halfway through. The engineer has already seen text, and the application may already have sent a successful HTTP status. The endpoint needs a way to distinguish a finished answer from a partial one.

**Streaming a response means delivering parts of a model’s output as they become available instead of waiting for the complete answer.**

## Choose What the Client Receives

Start with the unit the browser needs: a piece of text to append. A **token** is a unit the model uses to represent text. A **chunk** is a piece delivered by the streaming API. A chunk can contain part of a word, several words, or only whitespace. Do not assume that chunks line up with tokens, words, or sentences.

Spring AI’s `ChatClient` offers three streaming projections: `.content()` for text, `.chatResponse()` for the model response, and `.chatClientResponse()` for the response together with advisor context. Use `.stream().content()` when you need text. Its return type is `Flux<String>`: a Reactor publisher that can emit zero or more strings, then complete or fail. Use `.stream().chatResponse()` when you need the `ChatResponse` objects as well, for example to inspect provider metadata where it is available. Do not assume that each response carries usage information or that per-chunk values can be added together.

For a browser-facing endpoint, use **Server-Sent Events** (SSE), an HTTP response format for sending named events in one direction, from server to client. In this lesson, a `delta` event carries a JSON string that the client decodes and appends unchanged, a `done` event says the upstream stream completed normally, and a `failed` event says it ended with an error. These are names we choose for our endpoint, not event types Spring AI promises to send.

```mermaid
flowchart LR
    Q["Shipment question"] --> M["Model stream"]
    M -->|Text emitted| C["Text chunks"]
    C --> D["delta events"]
    D -->|Received| A["Visible answer"]
    M -->|Normal completion| F["Emit done"]
    M -->|Error| E["Emit failed"]
```
1. The application uses the **Shipment question** to start the **Model stream**.
2. The **Model stream** can emit zero or more **Text chunks**. Chunk boundaries do not tell you where to insert a space or a line break.
3. The application encodes the **Text chunks** as **delta events**. The client decodes each received delta and appends the text unchanged to the **Visible answer**, in order.
4. Normal completion produces a `done` event, even if no text was emitted. A client that receives it knows no more deltas are coming.
5. An upstream error produces a `failed` event instead, even if no text was emitted. A client that receives it can keep any visible text but mark the answer incomplete.

That last step is a protocol decision, not just a UI detail. A network connection can close without delivering either terminal event. Teach the client to treat a close without `done` or `failed` as an interruption, not a successful finish. Conversely, `done` in this example means the upstream publisher completed normally; it does not certify that the answer is correct or that generation ended for the reason you wanted. If your product distinguishes an answer cut off by a model output limit from a natural finish, inspect the provider’s finish information through `.chatResponse()` and define how to report it.

Use a single response when the consumer cannot act on a prefix. If you must validate the whole answer before showing any of it, buffering is part of the requirement, not a performance bug.

**Key points**
- Append chunks verbatim; they are not words or tokens.
- Start with `.stream().content()` for text and use `.chatResponse()` if you need metadata.
- Define how the client distinguishes completion, failure, and an interrupted connection.

## Build a Streaming Endpoint

Use a Spring Boot application with `spring-boot-starter-webflux` and `spring-ai-starter-model-openai`. WebFlux is Spring’s reactive web framework; it can write a publisher to an HTTP response without waiting for the whole result. In a Maven project already using Spring Boot dependency management, import the Spring AI bill of materials (BOM) and add the two starters. The BOM supplies Spring AI artifact versions.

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
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webflux</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.ai</groupId>
        <artifactId>spring-ai-starter-model-openai</artifactId>
    </dependency>
</dependencies>
```

For this example, start with a WebFlux application rather than adding WebFlux to a project that already uses Spring MVC. If both web starters are present, Boot normally selects the servlet application type. A `Flux` return type by itself does not select WebFlux.

Configure the key through the environment. The provider key belongs on the server, not in the browser or in the query string.

```yaml
spring:
  ai:
    openai:
      api-key: "${OPENAI_API_KEY}"
```

Here is the application entry point. Put it in the same package as the controller so component scanning finds the controller.

```java
package com.example.streaming;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class StreamingApplication {

    public static void main(String[] args) {
        SpringApplication.run(StreamingApplication.class, args);
    }
}
```

The controller builds a `ChatClient` once from the injected builder. Each valid request creates its own prompt and publisher. The publisher emits one event per text chunk, then sends `done` only after a normal completion. If the upstream fails, `onErrorResume` replaces that error signal with a `failed` event.

```java
package com.example.streaming;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.codec.ServerSentEvent;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

@RestController
public class ShipmentAnswerController {

    private static final Logger logger =
            LoggerFactory.getLogger(ShipmentAnswerController.class);

    private final ChatClient chatClient;

    public ShipmentAnswerController(ChatClient.Builder builder) {
        this.chatClient = builder.build();
    }

    @GetMapping(path = "/shipment/answer", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public Flux<ServerSentEvent<String>> answer(@RequestParam("question") String question) {
        if (question.isBlank() || question.codePointCount(0, question.length()) > 2_000) {
            throw new ResponseStatusException(
                    HttpStatus.BAD_REQUEST,
                    "Question must be nonblank and contain at most 2,000 Unicode code points");
        }

        return chatClient.prompt()
                .system("Answer in plain text. Do not invent shipment facts.")
                .user(question)
                .stream()
                .content()
                .map(chunk -> event("delta", chunk))
                .concatWith(Mono.just(event("done", "complete"))) // Only on normal completion.
                .onErrorResume(failure -> {
                    logger.warn("Shipment answer stream failed: {}",
                            failure.getClass().getSimpleName());
                    return Mono.just(event("failed", "The answer could not be completed."));
                });
    }

    private static final tools.jackson.databind.json.JsonMapper jsonMapper =
            tools.jackson.databind.json.JsonMapper.builder().build();

    private static ServerSentEvent<String> event(String name, String data) {
        String payload = "delta".equals(name) ? jsonMapper.writeValueAsString(data) : data;
        return ServerSentEvent.builder(payload).event(name).build();
    }
}
```

```mermaid
flowchart TD
    R["GET /shipment/answer"] --> Q["Bind required question parameter"]
    Q -->|Missing| B["HTTP 400"]
    Q -->|Present| V["Validate question in controller"]
    V -->|Blank or too long| B
    V -->|Valid| P["Prompt publisher"]
    P -->|Text| D["delta event"]
    P -->|Complete| C["done event"]
    P -->|Error| F["failed event"]
```
1. For **GET /shipment/answer**, WebFlux binds the required `question` parameter before invoking the controller. If the parameter is missing, WebFlux returns **HTTP 400** without invoking the method.
2. The controller validates a bound question before streaming. Blank or oversized input also goes to **HTTP 400** without asking the model.
3. Valid input goes to **Prompt publisher**. The controller describes the streaming work and returns it to the web framework.
4. For each text signal from **Prompt publisher**, the `map` operator creates a **delta event**.
5. On normal completion, `concatWith` subscribes to the `Mono` holding the **done event**. A `Mono` is a Reactor publisher that emits at most one value.
6. On error, `concatWith` does not run its second publisher. `onErrorResume` instead supplies the **failed event**, without exposing the provider error to the client.

With the application running on port `8080`, use `curl` to watch the stream. `--no-buffer` disables `curl`’s output buffering so you can see data as it arrives. It does not change buffering in your application or between the application and the client.

```bash
curl --no-buffer --get \
  --header 'Accept: text/event-stream' \
  --data-urlencode 'question=Explain a missed delivery window when the sorting hub lost power.' \
  http://localhost:8080/shipment/answer
```

Look for repeated `event:delta` and `data:` fields, then a terminal event. Do not expect fixed chunk sizes or a fixed delay between events. In this example, any error emitted by the mapped publisher becomes `failed`, including an upstream error before the first text chunk. A rejected question, by contrast, is an HTTP validation error before the publisher is returned.

The `GET` makes this lesson easy to try, but query strings can appear in browser history, access logs, and monitoring tools. Generating an answer also spends resources. For real customer questions, prefer an authenticated `POST` with a request body and use browser `fetch` or another client that can consume a streaming response. The native browser `EventSource` API opens a `GET`; it cannot send a `POST` body.

**Key points**
- Return `Flux<ServerSentEvent<String>>` so the HTTP layer can deliver each event as it arrives.
- Validate input before returning the stream; encode later failures as application events.
- Try the local endpoint with `curl --no-buffer`, but keep sensitive prompts out of URLs.

## Under the Hood

At startup, Spring AI auto-configuration supplies a `ChatClient.Builder` for the configured `ChatModel`, which is Spring AI’s chat-model interface. For the OpenAI starter in this example, the implementation is `OpenAiChatModel`. Spring constructs `ShipmentAnswerController` and its `ChatClient` once. WebFlux’s `RequestMappingHandlerMapping` registers the route from `@GetMapping`. None of those operations generates an answer.

At request time, `RequestMappingHandlerAdapter` invokes the controller method after Spring matches the route and resolves the argument. The calls to `prompt()`, `system(...)`, and `user(...)` describe this request’s messages. `stream().content()` selects a streaming result and exposes its text as a `Flux<String>`. The `Flux` is a recipe for delivering signals, not a list already populated with chunks.

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as WebFlux
    participant C as Controller
    participant E as SSE operators
    participant A as Chat client
    participant P as Provider
    B->>W: GET /shipment/answer
    W->>C: Invoke answer with bound question
    C->>A: Build text publisher
    C-->>W: Return SSE publisher
    W->>E: Subscribe to SSE publisher
    E->>A: Subscribe to text publisher
    A->>P: Open streaming request
    P-->>A: Send provider chunks
    A-->>E: Emit text
    E-->>W: Emit delta events
    W-->>B: Write delta events
    P-->>A: Finish provider response
    A-->>E: Complete text publisher
    E-->>W: Emit done before SSE completion
    W-->>B: Deliver done and end HTTP response
```
1. The browser requests `GET /shipment/answer` with a question and asks for SSE. WebFlux matches the route, binds the question, and invokes the controller.
2. The controller builds the ChatClient text publisher from the system and user messages. It returns an SSE publisher without waiting for a chunk or calling `subscribe()`.
3. WebFlux’s response-writing path subscribes to the SSE publisher. The subscription passes through the controller’s operators to the Spring AI text publisher.
4. The subscription drives the model’s outbound streaming request. The provider sends chunks on that separate HTTP exchange.
5. Spring AI emits text to the controller’s `map` operator, which creates a `delta` event for each emitted string. WebFlux frames the events and writes them to the browser.
6. In this successful trace, the provider finishes its response and the text publisher completes normally. `concatWith` emits `done` as an item before the SSE publisher signals completion.
7. WebFlux writes `done` and ends the HTTP response. The underlying connection need not close.

Two HTTP exchanges are involved. On the outbound side, `OpenAiChatModel` streams through the official OpenAI Java SDK. Spring AI decodes provider chunks into its chat response representation, and `content()` exposes the text projection. On the inbound side, WebFlux’s `ResponseBodyResultHandler` handles the controller return value; `ServerSentEventHttpMessageWriter` encodes the events for `text/event-stream`. You are translating one stream into another, not forwarding raw provider bytes.

With Boot’s default Reactor Netty server for WebFlux, **event-loop threads** handle socket readiness and run callbacks. An event loop services many connections instead of assigning a thread to wait on each one. A Reactor `map` does not switch threads by itself, so the text-to-event mapping can run on the thread delivering the upstream signal. Keep it cheap. A slow blocking operation inside that callback can delay unrelated connections sharing the same loop.

**Backpressure** is the subscriber’s ability to express how many items it is ready to receive. A Reactor subscription carries this demand and can also carry cancellation back through the chain. This is useful within the application, but it does not mean the browser controls how quickly the provider generates words. The two HTTP exchanges have separate buffers, and the provider may have generated work before it notices that you stopped reading.

If the browser disconnects and WebFlux detects it, the response subscription can be cancelled upstream. Cancellation is neither completion nor error, so it does not run `concatWith` or `onErrorResume` to send a terminal event. It also does not guarantee the provider stops immediately or that already generated output is free. A disconnected browser cannot receive your final status; observe cancellation on the server instead.

### See It Yourself

Set breakpoints in `ShipmentAnswerController.answer`, `OpenAiChatModel.stream`, and `ServerSentEventHttpMessageWriter.write`. Start with the controller breakpoint to see the route invocation and prompt construction. The model method and writer can assemble publishers before any bytes move, so their method-entry order is not proof of the network order. To see data actually flow, stop in the controller’s `map` callback: it runs as upstream text arrives, once per emitted chunk. Resume and watch the matching event arrive in the `curl` terminal.

For cancellation, temporarily attach `.doFinally(signal -> logger.info("Answer stream ended: {}", signal))` at the end of the controller’s chain. Run the same command and stop it after a few deltas. If the server detects the disconnect before the stream completes, look for `cancel`. A provider error that `onErrorResume` converts to a `failed` event can still look like normal completion to this outer `doFinally`, so keep a separate failure signal in the recovery callback. Remove debugger pauses when measuring latency: stopping an event-loop thread changes the behavior you are trying to observe.

**Key points**
- Startup builds clients and route mappings; subscription drives the provider exchange.
- Spring AI decodes one HTTP stream, and WebFlux encodes another.
- Reactor operators do not automatically move blocking work off I/O threads.
- Cancellation can free local resources without guaranteeing an immediate provider stop.

## Keep It Working Under Load

The easiest way to lose streaming is to collect the answer before returning it. This helper uses valid Reactor code, but it defeats incremental delivery. It also retains the full answer in memory for each active request.

```java
package com.example.streaming;

import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

public final class BufferedAnswer {

    public Mono<String> answer(Flux<String> chunks) {
        return chunks.collectList() // Wrong for streaming: waits for upstream completion.
                .map(parts -> String.join("", parts));
    }
}
```

Use per-chunk mapping, as in `ShipmentAnswerController`, when the client should see incremental text. Do not call `block()` to make the stream fit into a synchronous helper. Blocking waits for a result on the current thread; on an event-loop thread it can stall other work, and Reactor rejects certain blocking calls on nonblocking threads. If a final consumer really needs the full answer, use aggregation deliberately and put a bound on the maximum output.

One slow provider can occupy many connections if you admit every request. One slow reader can keep its response open long after the first token appears. Budget for open streams, not just requests per second: a service that accepts new work steadily can still accumulate active streams when each stream takes longer to finish. Cap concurrent generations according to provider limits and your application’s capacity. Reject excess work before starting the provider call so a busy service does not turn into a long invisible queue.

Measure **time to first delta**, the interval from accepting the request to seeing the first text event, separately from stream duration. Count active streams and record distinct outcomes for normal completion, upstream error, and cancellation. A final HTTP status alone cannot tell you whether an SSE answer finished. Compare timing at the server and at the client: if the server writes deltas steadily but the client sees a burst at the end, check the proxy or gateway for response buffering. Test the deployed route, not just the application port.

```mermaid
flowchart TD
    R["Incoming request"] --> A["Try to acquire a slot"]
    A -->|No capacity| H["Reject before streaming"]
    A -->|Slot acquired| O["Open model stream"]
    O --> W["Stream active"]
    W -->|Text arrives| T["Emit delta"]
    T --> W
    W -->|Upstream error| F["Emit failed"]
    W -->|Disconnect detected| C["Cancel local subscription"]
    W -->|Normal completion| D["Emit done"]
```
1. Try to acquire a local concurrency slot before opening the model stream. If no slot is available, return an HTTP error such as `503` without calling the provider.
2. Once admitted, open the model stream. Emit a `delta` for each text item and keep streaming.
3. The stream can fail or complete normally with or without emitting text. In the sample protocol, an error produces `failed` and normal completion produces `done`. A different design can map an early error to an HTTP status if the response has not committed.
4. If the client disconnects while the stream is active, cancellation can end the local subscription without a terminal event reaching the client. Release the slot when the admitted publisher completes, fails, or is cancelled, not when the controller returns.

Apply time limits to a specific failure. For instance, an **idle timeout** detects a publisher that emits no items for too long. Placing it on the text publisher means you are timing emitted text items, including whitespace-only chunks, not network packets or provider metadata. The helper below is an optional policy you can apply before mapping text into SSE events. The value illustrates placement; tune it for your provider and workload.

```java
package com.example.streaming;

import java.time.Duration;
import reactor.core.publisher.Flux;

public final class TextIdleBudget {

    public Flux<String> apply(Flux<String> chunks) {
        return chunks.timeout(Duration.ofSeconds(20)); // Resets after each text chunk.
    }
}
```

This policy covers the wait for the first item and the gaps between items. It does not impose a total generation deadline: a stream sending one chunk every few seconds can run indefinitely. A production service can set a separate total limit. If your gateway enforces its own idle timeout, align that with the application policy. A heartbeat, a small event used to keep an otherwise idle connection open, should not count as generated text or reset a timeout intended to detect a stalled model.

Do not automatically retry an entire stream after emitting deltas. A retry resubscribes, and the provider may start a fresh answer, not continue at the last byte. The user might see the opening paragraph twice or two incompatible explanations joined together. Even before the first delta, a retry can incur a second provider charge. If you offer retry after partial output, make it a new attempt and replace or separate the previous answer in the UI.

**Key points**
- Avoid aggregation and blocking on the path to the client.
- Bound active generations and hold capacity until the stream terminates or is cancelled.
- Measure first delta, duration, and outcome separately; verify flushing through the deployed proxy.
- Treat idle timeouts, total deadlines, and retries as different policies.

## What Streaming Is NOT

```mermaid
flowchart TD
    P["Partial text"] --> J["Validating a document"]
    P --> S["Showing draft text"]
    P --> R["Reconnecting after a drop"]
    J -->|Wait for complete content| V["Validate and parse"]
    S -->|Display without interpreting| A["Append the text"]
    R -->|No replay protocol| I["Start a new answer"]
```
1. **Partial text** is a prefix of an answer. What you do with it depends on whether you are validating, displaying, or recovering from a disconnect.
2. For **Validating a document**, **Wait for complete content** before you **Validate and parse**. You need the whole document to decide whether it satisfies the application’s contract.
3. For **Showing draft text**, **Display without interpreting** and **Append the text** to the existing answer. A chunk may break a word or markup syntax anywhere.
4. For **Reconnecting after a drop**, **No replay protocol** means you must **Start a new answer** rather than append the result as if it were a continuation.

### Not Incremental Structured Output

A model asked for JSON might send `{"status":"del` in one chunk and the rest in several later chunks. Parsing each chunk as a separate JSON document fails because the pieces are not documents. Parsing the accumulated prefix repeatedly is also wasteful, and a prefix that happens to parse does not prove the answer is finished. If the consumer needs one validated JSON object, wait for completion, then parse and validate. If you truly need incremental structured records, design a protocol that explicitly frames complete records and validate each record before using it.

### Not a Safe Render Boundary

A delta is not a trusted HTML fragment, and a chunk boundary is not a Markdown boundary. Render deltas as text rather than assigning them to an HTML property. If you support rendered Markdown, apply your rendering and sanitization policy to the assembled content. Also decide whether output may be displayed before review: if the answer must pass a whole-response check, you cannot undo what the user already read. Buffer before display or use a review strategy explicitly designed for incremental disclosure.

### Not Resumable Delivery

An SSE client can reconnect, but reconnection alone does not recover an answer. The sample endpoint has no event IDs or storage for replay, and each request starts a new model invocation. If you use `EventSource`, close it when you receive `done` or `failed`; otherwise its automatic reconnection can open a new request. Actual resume needs a way to identify the original generation and the client’s last received position, plus server logic that can supply what was missed. An SSE event ID can encode both the generation and position, and the server can replay stored events or reconstruct them from retained output. Build that only if the product needs it.

**Key points**
- Validate complete documents, not arbitrary model chunks.
- Display deltas as plain text unless you have an explicit safe rendering policy.
- A reconnect starts a new generation unless you implement replay.

## Putting It All Together

For the shipment assistant, the smallest useful contract is plain-text deltas plus one named terminal event. The browser appends text; the server owns the provider credentials and the stream lifecycle. An interrupted answer stays visible but is labelled incomplete. A retry starts a fresh answer instead of attaching another generation to the old one.

```mermaid
flowchart LR
    Q["Validated question"] --> S["Consume SSE response"]
    S -->|delta received| D["Append decoded text"]
    S -->|done received| F["Finished answer"]
    S -->|failed received or stream ends without a terminal event| I["Incomplete answer"]
    I -->|User chooses retry| N["New answer"]
```
1. A **Validated question** has passed the HTTP checks. WebFlux subscribes to the returned publisher to write the SSE response.
2. The browser decodes and appends text from each `delta` it receives.
3. The browser marks the answer **Finished** only when it receives `done`.
4. The browser marks the answer **Incomplete** if it receives `failed` or the response ends without a terminal event, even if the model finished on the server.
5. An explicit retry starts a **New answer**. The browser does not append its deltas to the previous attempt.

Verify more than the happy path. Test with an upstream publisher that can emit one chunk, stay open, and then emit another. Check that the first `delta` reaches the client before you allow the second chunk or completion. Then test an upstream error after one chunk: the client should receive the first `delta`, a `failed` event, and no `done`. Finally, cancel an open response from the client and check that cancellation reaches the upstream publisher. These checks do not require a live model or assumptions about how it splits text.

Run a deployed-path check through the same proxy or gateway your users reach. If the client sees no improvement in time to first delta, find where the response is being held before changing prompts or model settings. If the first delta arrives quickly but many streams fail midway, inspect stream duration, idle limits, and provider capacity. Those are different failures and need different fixes.

Keep streaming when a person benefits from reading a good prefix. Keep a conventional response when correctness depends on withholding the whole result until it is complete. The boundary is not whether the model supports streaming. It is whether your application can give partial output an honest meaning.

**Key points**
- Deliver text early only when the client can use it safely.
- Verify early delivery, mid-stream failure, and cancellation as separate behaviors.
- Choose a full response when only a complete, validated answer is useful.
