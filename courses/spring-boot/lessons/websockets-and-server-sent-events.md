# WebSockets and Server-Sent Events

At 9:00 a.m., a warehouse supervisor opens the packing dashboard. It asks the server for the packing-line status every five seconds, even when nothing changes. That repeated request is called polling. With one tab, it seems harmless; during a shift change, every open tab asks the same question.

You replace those requests with one HTTP response that stays open. The server sends the current count first, then another count when it changes. The dashboard no longer has to guess when to ask, and a supervisor who opens the page halfway through a shift still gets a useful first screen.

Then the dispatch team asks for a live coordination panel. Operators need to send short messages and receive replies without opening a new HTTP request for each message. Unlike the packing dashboard, this panel needs both sides to initiate messages.

The two screens have different failure rules. If the dashboard misses a count, the next complete count replaces it. If an operator sends a dispatch message and the connection drops before the reply, the operator cannot tell whether the server received it. Choosing a transport does not resolve that uncertainty.

**Server-Sent Events (SSE) deliver server-to-client events over an open HTTP response; WebSockets let either side send messages over the same connection after an opening handshake.**

## Choose by Direction and Recovery

Start by asking who needs to speak without waiting for a request. If only the server does, use SSE for the live updates and ordinary HTTP requests for occasional actions. If both sides frequently send independent messages, consider WebSockets. A button that resets a counter does not, on its own, justify switching the dashboard to WebSockets.

Then ask what the client needs after a disconnect. A *snapshot* is a complete view of the current state, such as “42 packages packed.” A *replay* is delivery of events that the client missed. If a snapshot is enough, you can reconnect and fetch the current state. If every event matters, the server needs a retained history and a rule for resuming from a known position. Neither transport retains that history for you.

```mermaid
flowchart TD
    Q["Who initiates frequent messages?"] -->|Server only| S["SSE plus HTTP actions"]
    Q -->|Both sides| W["Consider WebSocket"]
    S --> R["What must survive a disconnect?"]
    W --> R
    R -->|Current state only| N["Send a fresh snapshot"]
    R -->|Every event| H["Retain and replay events"]
```
1. **Who initiates frequent messages?** asks who needs to send without first receiving a request.
2. **Server only** leads to **SSE plus HTTP actions**: keep the updates on one stream and submit occasional changes separately.
3. **Both sides** leads to **Consider WebSocket**: either side can send over the connection without waiting for the other.
4. Both paths reach **What must survive a disconnect?** because connection direction does not decide recovery.
5. **Current state only** leads to **Send a fresh snapshot** so the client can replace stale state without reconstructing it.
6. **Every event** leads to **Retain and replay events** so the server can recover messages no longer available on the live connection.

An SSE response has the media type `text/event-stream`. It is text, and a blank line ends each event. This stream carries a named event called `packing-count`; its payload is just the text `42`. A line starting with `:` is a comment. The server can send comments to keep an otherwise idle stream active without delivering another application event.

```text
event: packing-count
data: 42

: keepalive

```

Browsers consume SSE through `EventSource`, which normally reconnects after a dropped stream. The browser's `WebSocket` API instead delivers messages over an established connection; your code decides when to reconnect and what to do afterward. In either case, the trade is fewer repeated requests in exchange for holding open connections and managing their lifetime.

**Key points**
- Choose the transport by message direction, then design recovery separately.
- SSE works well for replaceable snapshots and occasional HTTP actions.
- WebSockets give both peers a way to send, not a delivery guarantee.

## Build the Packing Dashboard

The examples use Spring MVC, Spring's Servlet-based web framework. An *emitter* is the server-side object the application uses to send events after the controller method returns. A WebSocket *handler* receives connection and message callbacks. Add this dependency to a Boot-managed Maven project. It brings in `spring-boot-starter-webmvc` transitively:

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-websocket</artifactId>
    </dependency>
</dependencies>
```

Use separate files for the Java types, under `com.example.live`. The opening example keeps state in one application process and binds to the local machine. Do not expose these routes as-is: anyone who can reach the example can read or increment the count. The server's SSE timeout is a custom setting, in milliseconds, bound to the controller constructor; it is not a Boot property.

```yaml
server:
  address: 127.0.0.1
  port: 8080

packing:
  stream-timeout-ms: 60000
```

```mermaid
flowchart LR
    B["Dashboard"] -->|Open stream| C["Packing controller"]
    C -->|Register| G["Client registry"]
    G -->|Initial count| B
    B -->|Record packed item| C
    C -->|Increment count| G
    G -->|New count| B
    B -->|Open socket and send text| D["Dispatch handler"]
    D -->|Reply with received text| B
```
1. **Dashboard** opens a stream on **Packing controller** to start receiving named SSE events.
2. **Packing controller** registers the stream in **Client registry** so later requests can find it.
3. **Client registry** sends the **Initial count** to **Dashboard**, which can render immediately.
4. **Dashboard** asks **Packing controller** to **Record packed item** with a separate HTTP request.
5. **Packing controller** tells **Client registry** to **Increment count**, updating the snapshot before sending it.
6. **Client registry** sends the **New count** to **Dashboard** and to any other registered stream.
7. **Dashboard** opens a WebSocket to **Dispatch handler** and sends it text.
8. **Dispatch handler** replies with the received text. This shows a connection round trip, not delivery to another operator.

The controller uses `SseEmitter`, Spring MVC's dedicated SSE return type. It delegates to a single in-memory registry. A *registry* here is just the collection of connected emitters plus the current count.

```java
package com.example.live;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

@RestController
@RequestMapping("/packing")
public class PackingController {
    private final PackingStreams streams;
    private final long streamTimeoutMs;

    public PackingController(
            PackingStreams streams,
            @Value("${packing.stream-timeout-ms}") long streamTimeoutMs) {
        this.streams = streams;
        this.streamTimeoutMs = streamTimeoutMs;
    }

    @GetMapping(path = "/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter events() {
        return streams.open(streamTimeoutMs);
    }

    @PostMapping("/packed")
    public long packed() {
        return streams.recordPacked();
    }
}
```

Both opening a stream and publishing a count take the same lock, the registry object's monitor. That serializes the first snapshot with subsequent updates: a new subscriber cannot receive count `43` and then an initial snapshot of `42`. This is deliberately a small example. It holds the lock during network writes, which is the first thing to change before using it under load.

```java
package com.example.live;

import java.io.IOException;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

import org.springframework.stereotype.Component;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

@Component
public class PackingStreams {
    private final Set<SseEmitter> clients = new LinkedHashSet<>();
    private long packed;

    public synchronized SseEmitter open(long timeoutMs) {
        var emitter = new SseEmitter(timeoutMs);
        emitter.onCompletion(() -> remove(emitter));
        emitter.onTimeout(() -> remove(emitter));
        emitter.onError(error -> remove(emitter));
        clients.add(emitter);
        sendCount(emitter, packed);
        return emitter;
    }

    public synchronized long recordPacked() {
        long count = ++packed;
        for (SseEmitter emitter : List.copyOf(clients)) {
            sendCount(emitter, count);
        }
        return count;
    }

    private void sendCount(SseEmitter emitter, long count) {
        try {
            emitter.send(SseEmitter.event()
                    .name("packing-count")
                    .data(Long.toString(count)));
        } catch (IOException | IllegalStateException sendFailure) {
            remove(emitter);
        }
    }

    private synchronized void remove(SseEmitter emitter) {
        clients.remove(emitter);
    }
}
```

All three lifecycle callbacks remove the same entry. Removal is *idempotent*: doing it again has no additional effect. The send failure also removes the emitter so the registry won't keep trying it. For an `IOException` during a send, Spring MVC's guidance is to let the Servlet container report the async error rather than call `completeWithError` yourself.

The dispatch endpoint uses a text WebSocket directly. This is often called a *raw WebSocket handler*: the code sends and receives messages without a higher-level messaging protocol. The `WebSocketSession` represents one connection. Keep the handler stateless here: one Spring handler object can serve many sessions.

```java
package com.example.live;

import org.springframework.stereotype.Component;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;

@Component
public class DispatchSocket extends TextWebSocketHandler {
    @Override
    protected void handleTextMessage(
            WebSocketSession session, TextMessage message) throws Exception {
        session.sendMessage(new TextMessage("Received: " + message.getPayload()));
    }
}
```

`@EnableWebSocket` enables Spring's Servlet WebSocket configuration, and `WebSocketConfigurer` registers the handler at `/dispatch`. The example keeps Spring's default same-origin restriction: serve the page from the same scheme, host, and port. In particular, `localhost` and `127.0.0.1` are different hosts for this check.

```java
package com.example.live;

import org.springframework.context.annotation.Configuration;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;

@Configuration(proxyBeanMethods = false)
@EnableWebSocket
public class LiveWebConfiguration implements WebSocketConfigurer {
    private final DispatchSocket dispatchSocket;

    public LiveWebConfiguration(DispatchSocket dispatchSocket) {
        this.dispatchSocket = dispatchSocket;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        registry.addHandler(dispatchSocket, "/dispatch");
    }
}
```

Run this with a Boot application whose component scan includes `com.example.live`. From the browser console on a page served by that application, open both connections. An SSE event named `packing-count` goes to a listener of that name, not to the default `onmessage` callback. The WebSocket client waits for `open` before sending.

```javascript
const counts = new EventSource("/packing/events");
const firstCount = new Promise(resolve => {
    counts.addEventListener("packing-count", resolve, { once: true });
});
counts.addEventListener("packing-count", event => {
    console.log("Packed:", event.data);
});

const dispatchUrl = new URL("/dispatch", location.href);
dispatchUrl.protocol = location.protocol === "https:" ? "wss:" : "ws:";
const dispatch = new WebSocket(dispatchUrl);
dispatch.addEventListener("open", () => dispatch.send("Station 4 needs labels"));
dispatch.addEventListener("message", event => console.log(event.data));

await firstCount;
await fetch("/packing/packed", { method: "POST" });
```

In a fresh process the SSE listener sees the initial `0`, then `1` after the POST. The socket logs `Received: Station 4 needs labels`; its reply need not arrive in any particular order relative to the count events. Call `counts.close()` and `dispatch.close()` when the owning screen no longer needs them. Otherwise a screen that is mounted repeatedly can leave extra connections open.

**Key points**
- Return a fresh `SseEmitter` per stream and remove it on completion, timeout, or error.
- Send an initial snapshot; do not make a new subscriber wait for the next update.
- The WebSocket example replies to its own sender; it does not broadcast or persist messages.

## Under the Hood

At startup, Spring creates the controller, the registry, and the dispatch handler as beans. `RequestMappingHandlerMapping` registers the two HTTP routes from the controller annotations. `RequestMappingHandlerAdapter` prepares its return-value handling, including `ResponseBodyEmitterReturnValueHandler`. Separately, the WebSocket configuration calls `registerWebSocketHandlers`; Spring maps `/dispatch` to a `WebSocketHttpRequestHandler`. Those mappings exist before any browser connects. Application code creates an emitter for each SSE request and Spring MVC creates the async request state around it; Spring creates a WebSocket session for each accepted WebSocket connection. None of these are startup objects.

For SSE, *Servlet async processing* means the HTTP request can outlive the thread that first dispatched it. It does not mean that every later write is nonblocking. The difference is visible in the two requests in this diagram.

```mermaid
sequenceDiagram
    participant B as Browser
    participant M as MVC
    participant R as Registry
    participant O as Output
    B->>M: GET packing events
    M->>R: Open emitter
    R->>R: Register and stage snapshot
    R-->>M: Return emitter
    M->>M: Start async and attach writer
    M->>O: Drain staged snapshot
    O-->>B: Deliver packing count
    B->>M: POST packed
    M->>R: Increment and send
    R->>O: Write and flush event
    O-->>B: Deliver new packing count
    M-->>B: Return POST response
```
1. **Browser** sends **GET packing events** to **MVC**, which matches the streaming controller method.
2. **MVC** asks **Registry** to **Open emitter** for that response.
3. **Registry** does **Register and stage snapshot** before MVC installs the writer, so the first send is held in the emitter.
4. **Registry** returns the emitter to **MVC**, handing over the controller's return value rather than finishing the response.
5. **MVC** does **Start async and attach writer**, keeping the response open when the initial request thread returns.
6. **MVC** tells **Output** to **Drain staged snapshot** through the writer it just attached.
7. **Output** delivers **packing count** to **Browser** as an SSE event that the browser can parse.
8. **Browser** sends **POST packed** to **MVC** as an independent request.
9. **MVC** asks **Registry** to **Increment and send** the next count.
10. **Registry** calls the emitter, which tells **Output** to **Write and flush event** on the sending thread.
11. **Output** delivers **new packing count** on the open stream, not as the POST body.
12. **MVC** returns **POST response** after the controller returns. The diagram shows the server's processing order; it does not promise which response the browser observes first.

Here's why the staging step matters. `DispatcherServlet` routes the GET to the controller through `RequestMappingHandlerAdapter`. The controller calls `streams.open`, which calls `SseEmitter.send` *before returning the emitter*. At that point there is no response-writing handler attached. `ResponseBodyEmitter`, the parent of `SseEmitter`, stores the early send in a pending collection rather than trying to write to an unbound response. That collection is not a history of events that have already been sent.

Once the controller returns, `ResponseBodyEmitterReturnValueHandler` handles the return value. `SseEmitter` supplies the event-stream content type if the response does not already have one. The return-value handler uses a `DeferredResult` to represent eventual completion of the async request. `WebAsyncManager.startDeferredResultProcessing` starts Servlet async processing, and the return-value handler initializes the emitter with a handler that uses MVC's `HttpMessageConverter` instances to write the data to the response. Initialization drains pending sends; it does not wait for another request to trigger them.

Calls to `send` use the attached handler once it is initialized. In this example the POST's Servlet request thread builds each SSE event and, for an initialized emitter, invokes the handler to write through MVC's message converters and flush the response. If a POST reaches a newly registered emitter before initialization, that send is staged behind the snapshot and drained by the GET's return-value handling. The original GET no longer needs a thread sitting on it, but a slow write can still occupy the POST thread. When the emitter completes normally, the async result lets MVC finish request processing. Timeouts or transport errors can also end the stream; cleanup belongs on those paths as well as on explicit application completion.

The classic WebSocket handshake begins as an HTTP request that asks the server to switch protocols. In an HTTP/1.1 handshake, success is `101 Switching Protocols`. After that, the connection carries WebSocket *frames*, the protocol's pieces of a message, rather than another controller request for each message.

```mermaid
sequenceDiagram
    participant B as Browser
    participant H as HTTP handler
    participant T as Tomcat
    participant A as Dispatch
    B->>H: Request protocol upgrade
    H->>H: Check handshake and origin
    H->>T: Upgrade connection
    T-->>B: 101 Switching Protocols
    T->>A: Notify connection opened
    B->>T: Send text message
    T->>A: Deliver TextMessage
    A->>T: Send reply on session
    T-->>B: Deliver reply message
```
1. **Browser** sends **Request protocol upgrade** to **HTTP handler** on `/dispatch`.
2. **HTTP handler** does **Check handshake and origin** so only acceptable requests proceed.
3. **HTTP handler** asks **Tomcat** to **Upgrade connection** and hand it to the WebSocket runtime.
4. **Tomcat** returns **101 Switching Protocols** to **Browser**, ending the HTTP/1.1 handshake successfully.
5. **Tomcat**, through Spring's adapter, calls **Notify connection opened** on **Dispatch**.
6. **Browser** sends **Send text message** over the upgraded connection.
7. **Tomcat**, through the adapter, does **Deliver TextMessage** to **Dispatch** instead of routing a new HTTP request.
8. **Dispatch** calls **Send reply on session**, asking **Tomcat** to write to that same connection.
9. **Tomcat** does **Deliver reply message** to **Browser**, which receives a WebSocket message event.

More precisely, `DispatcherServlet` finds the mapped `WebSocketHttpRequestHandler`. The handler runs its handshake interceptors, including the origin check, before delegating to a `HandshakeHandler`. The handshake handler checks that the request is a valid upgrade and uses a `RequestUpgradeStrategy` to ask the Jakarta WebSocket runtime to accept it. At that point the Servlet container manages the upgraded connection.

Spring's `StandardWebSocketHandlerAdapter` bridges that runtime to Spring's `WebSocketHandler`. On open, it initializes the Spring session with the underlying Jakarta session and registers message callbacks before notifying the Spring handler with `afterConnectionEstablished`. For incoming text, the adapter invokes `handleMessage` with a Spring `TextMessage`. `AbstractWebSocketHandler` dispatches it to `handleTextMessage`, which is the method `DispatchSocket` overrides. Those callbacks run when the container delivers connection events, not on a thread that loops inside the original HTTP controller. The example's reply is sent from the message callback, so slow work there delays that callback's return.

### See It Yourself

Start the app and run these in two terminals. `-N` tells `curl` not to buffer the response output; it does not change any server or proxy buffering. The first terminal shows the snapshot as soon as it arrives and the next count after the POST.

```bash
curl -N http://127.0.0.1:8080/packing/events
```

```bash
curl -X POST http://127.0.0.1:8080/packing/packed
```

To see the thread boundary, set a breakpoint in `ResponseBodyEmitterReturnValueHandler.handleReturnValue` and another in `PackingStreams.recordPacked`. The first is reached on opening the GET; the second is reached by the separate POST. For the socket, inspect the browser's Network panel for `/dispatch`, then place a breakpoint in `DispatchSocket.handleTextMessage`. Sending another message hits that breakpoint without issuing another handshake.

**Key points**
- Spring builds routes and handler infrastructure at startup; clients get their own state at runtime.
- A send before the controller returns is staged until MVC attaches the response writer.
- Servlet async releases the original dispatch thread, not the thread doing a blocking write.
- The WebSocket handshake is HTTP; subsequent messages are delivered by container callbacks.

## Keep Slow and Disconnected Clients Cheap

The example's bottleneck is not the `LinkedHashSet`. It is the fact that the producer, which creates updates, also writes each update to every client. One receiver that stops reading can eventually slow the network write. Under the registry lock, that write delays later subscribers and producers as well. Replacing the set with a concurrent collection would still leave each POST responsible for writing to every socket.

```mermaid
flowchart TD
    P["Producer publishes snapshot"] --> M["Keep newest revision in one pending slot per client"]
    M -->|No drain scheduled or running| S["Claim and schedule one drain"]
    M -->|Drain already scheduled or running| K["Leave pending snapshot for that drain"]
    S --> D["Take latest snapshot and write outside locks"]
    D -->|Write succeeds and another snapshot is pending| D
    D -->|Write succeeds and slot is empty| W["Mark idle atomically with empty check"]
    W -->|Next update| P
    D -->|SSE write throws IOException| C["Remove client and discard pending work; container handles async error"]
```
1. **Producer publishes snapshot** retains only the newest revision in the client's pending slot, without writing to the network.
2. If no drain is scheduled or running, the publisher claims and schedules one. Otherwise, the existing drain handles the pending snapshot.
3. The drain takes the latest pending value and writes it outside the locks.
4. After a successful write, the drain checks the slot under the same lock used by publishers. If work is pending it continues; otherwise it marks itself idle in the same critical section. The next publisher can then schedule a drain.
5. If an SSE write throws `IOException`, remove the client and discard its pending work. Let the Servlet container report the async error; do not call `completeWithError` for that write failure.

The wrong fix is to schedule one send for every update in an unbounded queue. The producer may look fast in a test while the queue accumulates work that cannot be sent. This example is intentionally a bad design; `newSingleThreadExecutor()` queues work without a capacity limit.

```java
package com.example.live;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class UnboundedSendQueue implements AutoCloseable {
    private final ExecutorService writer = Executors.newSingleThreadExecutor();

    public void submit(Runnable send) {
        writer.execute(send); // Wrong: a slow send lets stale work accumulate.
    }

    @Override
    public void close() {
        writer.shutdownNow();
    }
}
```

For replaceable counts, the right unit of pending work is the latest value, not every intermediate increment. This mailbox is the per-client data structure, not a complete sender. It keeps one unsent value. It also remembers the newest revision accepted, so an older update arriving after a newer update was drained cannot resurrect stale state.

```java
package com.example.live;

import java.util.Optional;

public final class LatestPackingSnapshot {
    public record Snapshot(long revision, long count) {}

    private long latestRevision = -1;
    private Snapshot pending;

    public synchronized void offer(Snapshot snapshot) {
        if (snapshot.revision() > latestRevision) {
            latestRevision = snapshot.revision();
            pending = snapshot; // Right: overwrite an unsent snapshot.
        }
    }

    public synchronized Optional<Snapshot> take() {
        Snapshot snapshot = pending;
        pending = null;
        return Optional.ofNullable(snapshot);
    }
}
```

Assign nonnegative revisions in authoritative state order. A production sender needs a scheduling guard as well: at most one scheduled or running drain per client, and a final check for newly pending work when the drain goes idle. Coordinate that check with the publisher so an update arriving during the handoff is not stranded. Write outside the registry and mailbox locks. Bound the number of connections and the worker pool, and make rejection visible by shedding a connection or rejecting a new subscription, rather than silently leaving a live-looking stream stale. This design bounds pending memory; it does not make a blocked socket write fast.

For WebSockets, the reply-only example does not need a background sender. Once several threads can send to a session, serialize writes. Spring's `ConcurrentWebSocketSessionDecorator` provides serialized sends and can limit buffered bytes. Create one wrapper per connection and route all senders through it; wrapping the session anew for each send gives each wrapper its own coordination state. Its send-time limit is not an independent timer that can interrupt any stuck write the instant the limit elapses. Keep the application queue bounded separately, and enforce connection and write limits at the layers that own them.

Idle connections also fail outside your process. A reverse proxy, which forwards client requests to your application, may buffer an SSE response or close an idle connection. Configure the stream route not to buffer events where your proxy supports that, and test through the same network path users take. Send periodic SSE comments or WebSocket ping frames at an interval shorter than the shortest applicable idle timeout. A heartbeat can expose a dead connection on a later write; it is not proof that the browser processed a business event. Nor does a heartbeat reset an absolute application timeout such as the example's 60-second async timeout.

Protect connection establishment and actions separately. An *origin* is a page's scheme, host, and port. Checking it limits where a browser page can establish a connection; it does not establish the user's identity. Authenticate subscriptions, authorize which line or dispatch room they can access, and authorize each WebSocket command against the current user's permissions. Limit message size and frequency. For a cookie-authenticated dashboard, keep cross-site request forgery protection on the POST; checking the WebSocket origin does not protect that HTTP route.

**Key points**
- Bound connection count, pending work, and concurrent writers; each protects a different resource.
- Drop superseded snapshots, not business events that must be delivered.
- Test buffering, idle expiry, and disconnect cleanup through the production proxy path.
- Authenticate connections and authorize both subscriptions and commands.

## What WebSockets and Server-Sent Events Are NOT

```mermaid
flowchart LR
    T["Live transport"] -->|Need missed events| H["Retained history"]
    T -->|Need command certainty| A["Stable command ID and stored outcome"]
    T -->|Need cross-instance updates| F["Shared event source"]
```
1. **Live transport** connects one client to the instance serving it; it is the starting point for each requirement.
2. **Need missed events** leads to **Retained history**, which gives a reconnecting client something to replay.
3. **Need command certainty** leads to **Stable command ID and stored outcome**: the ID identifies a retry, and the stored outcome lets the server answer without repeating the state change.
4. **Need cross-instance updates** leads to **Shared event source**, which lets instances find out about updates they did not produce.

### Not a Durable Event Log

An SSE event can carry an `id` field. On an automatic reconnection, a browser with a stored event ID sends it in the `Last-Event-ID` request header. That value is a *cursor*, a position from which replay can start. Setting an ID does not make the original event available on the server.

```text
id: 218
event: packing-count
data: 42

```

If you promise replay, retain the events, authorize the replay against the same subscription, and send events strictly after the cursor. Define how to handle a cursor older than your retained history. For snapshots, that can mean sending a replacement state; for a feed where every record matters, it may require fetching history from a different endpoint. Coordinate replay with the live feed so an event published during the handoff is not skipped. The example sends no IDs because it promises a fresh snapshot, not replay.

### Not Proof a Command Succeeded

A WebSocket send can succeed locally, then the connection can fail before the client receives a reply. Retrying the command without an identifier can execute it twice. The same ambiguity applies to the example's incrementing POST. Do not auto-retry it as written.

If retries must be safe, give the command a stable ID and reuse it on each attempt. Store the resulting outcome with that ID in the same transaction as the state change; a duplicate returns the stored result instead of applying the change again. Send the acknowledgement, meaning an application-level statement of the outcome, only after the change is committed. The dispatch example's `Received:` reply does not make such a promise.

### Not a Cross-Instance Broadcast System

With two application instances, a subscriber on instance A is not in instance B's registry. The example's count is also local, so the values themselves diverge. Keeping a particular browser on one instance does not fix updates produced elsewhere.

In a multi-instance system, store the authoritative count outside those processes and use a shared source to distribute changes. Each instance still writes to its own clients. If the shared feed can drop messages, refresh a snapshot on reconnect or after detecting a gap. If all messages must survive gaps, the shared source needs retained history too.

**Key points**
- `Last-Event-ID` gives you a resume position, not the data to resume from.
- A successful transport write does not prove a command committed.
- Every connected client belongs to one instance; sharing events is a separate design.

## Putting It All Together

Keep the packing counter on SSE with a separate POST. Establish the recovery rule now: on every new connection, send a complete snapshot, and replace the rendered count when the next snapshot arrives. That rule works for a paused tab, an interrupted connection, and a deployment that closes streams, provided the server reads the snapshot from authoritative state rather than resetting it on every process restart.

Use the raw WebSocket endpoint to learn the connection lifecycle. Keep it for dispatch only if the product actually needs frequent two-way messaging. Before promising dispatch delivery, decide whether a message is ephemeral, meaning it can be lost when nobody is listening, or must be stored and recovered. A working echo proves the connection path, not the product's delivery behavior.

```mermaid
flowchart TD
    U["Open dashboard"] --> S["Render full snapshot"]
    S --> L["Apply live replacements"]
    L -->|Stream disconnects| R["Reconnect and fetch snapshot"]
    R --> S
    L -->|Operator records item| P["Submit HTTP action"]
    P -->|State changes| L
```
1. **Open dashboard** establishes an SSE connection and moves to **Render full snapshot** so the first screen reflects the current count.
2. **Render full snapshot** leads to **Apply live replacements**; each later event is another complete count.
3. **Stream disconnects** leads to **Reconnect and fetch snapshot** because the browser might have missed updates.
4. **Reconnect and fetch snapshot** returns to **Render full snapshot**; the new stream's initial event replaces stale state.
5. **Operator records item** leads to **Submit HTTP action** on a separate request, while the SSE connection stays open.
6. **State changes** leads back to **Apply live replacements** because the stream distributes the updated count to every connected dashboard.

Verify recovery before optimizing for connection count. Open two tabs, record an item, and check that they converge. Disconnect one tab, record more items, and reconnect it; the first event on the new stream should be the current count. Then repeat through the proxy and with a client that stops reading. Watch active connections, send duration, and dropped or rejected work so you can distinguish high demand from a slow-client problem. The in-memory example teaches the protocol and lifecycle; the bounded writer and shared state are what make the same design viable beyond one local process.

**Key points**
- Start with SSE and ordinary HTTP actions when only server updates need a live channel.
- Use WebSockets when both peers need to initiate frequent messages.
- Verify recovery and slow-client behavior, not just the first successful message.
