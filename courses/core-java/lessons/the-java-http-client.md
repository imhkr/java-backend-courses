# The Java HTTP Client

Your checkout service needs a delivery quote before it can show the customer a total. The quote service exposes `GET /quotes/standard` and returns a price in cents. Your first implementation makes the call and parses the reply. It works on your laptop.

Then the quote service sends `503 Service Unavailable` during a rollout. Checkout tries to parse the error page as a number. The next morning, the quote service accepts connections but stops answering promptly. Checkout requests pile up while they wait.

You change the integration to reuse one client, put a time limit on each request, and inspect the status before parsing the reply. You also put a cap on the number of quote calls checkout can have in flight, meaning calls that have started but not yet finished.

Now checkout can distinguish four outcomes: a valid price, a complete response with an unexpected status, a complete `200 OK` response with an invalid price, or a call that failed before yielding a complete response. That distinction helps checkout decide what to show the customer and what to record for diagnosis.

**The Java HTTP client is the `java.net.http` API for sending HTTP requests and receiving their status, headers, and body, either by waiting for the result or by receiving it later through a future.**

## One Client, Many Requests

The API separates the settings you share from the details of one call. An `HttpClient` holds policies such as the connection timeout and whether to follow redirects. A redirect is a response that tells the caller to try a different address. Reuse the client across calls that should have the same policies.

An `HttpRequest` describes one request: its address, method, headers, optional body, and optional time limit. Headers are named fields such as `Accept`, which tells the server which response formats the caller can read. A built request is immutable: you cannot change its fields after building it. Its builder is mutable, so keep the builder local to the code assembling the request.

An `HttpResponse<T>` contains a status code, headers, and a body of type `T`. A `BodyHandler<T>` chooses how to consume the body once the status and headers are available. For example, `BodyHandlers.ofString()` reads the whole body into a `String`. The HTTP client does not know whether that string is a valid quote.

```mermaid
flowchart LR
    A["Checkout"] --> B["HTTP request"]
    B --> C["Shared client"]
    C -->|"Send request"| D["Quote service"]
    D -->|"Status, headers, and any body"| C
    C -->|"Pass status and headers"| E["Body handler"]
    E -->|"Select"| F["Body subscriber"]
    C -->|"Deliver body data"| F
    F -->|"Supply body value"| C
    C -->|"Construct"| G["HTTP response"]
    G --> A
```
1. `Checkout` builds an `HTTP request` and passes it to the `Shared client`.
2. The `Shared client` applies its policies and sends the request to the `Quote service`.
3. The `Quote service` sends a status, headers, and any body back to the `Shared client`.
4. The `Shared client` passes the status and headers to the `Body handler`, which selects a `Body subscriber`.
5. The client delivers body data to the subscriber, which supplies the body value. With `ofString()`, that value is ready after the whole body has been read.
6. The client constructs the `HTTP response` with the status, headers, and body value. `Checkout` decides whether it represents a usable quote.

Build the shared client at application startup. This example names both the connection timeout and the preferred protocol. `HTTP_2` is a preference, not a requirement: a server that only supports HTTP/1.1 can still answer the request. `NEVER` makes it explicit that checkout will not follow redirects to another address.

```java
package com.example.quotes;

import java.net.http.HttpClient;
import java.time.Duration;

public final class QuoteClients {
    private QuoteClients() {
    }

    public static HttpClient create() {
        return HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(300)) // New connections only.
                .followRedirects(HttpClient.Redirect.NEVER)
                .version(HttpClient.Version.HTTP_2)
                .build();
    }
}
```

A connection timeout applies when the client needs to establish a new connection. It does nothing when the client can reuse one. Reuse matters because establishing a connection costs time and consumes network resources; an HTTPS connection must also establish TLS, the protocol that encrypts the traffic and authenticates the server.

The component that creates the client owns its shutdown. In a service, stop accepting new work and let outstanding calls finish before closing the shared client. In a command-line program, a try-with-resources block around the entire run is a good fit. A try-with-resources block around *each request* is not: it closes the client just when another request could reuse it.

**Key points**
- Reuse one `HttpClient` for calls that share connection and redirect policies.
- Build an `HttpRequest` with the address, method, headers, and budget for the call.
- Choose a body handler that matches the response size and how you need to read it.

## Treat the Status as Data

Start with a blocking call: `send` waits on the calling thread until the response is available according to the body handler, or the call fails. With `ofString()`, that means the body has been read into memory before `send` returns. For a quote endpoint that returns a few digits and whose response size you control, that is a reasonable starting point.

The common mistake is to treat every reply as a price. This method returns a number for a successful reply, but it also returns `0` if a server sends a `503` with the body `0`. If the server instead sends an HTML error page, parsing throws `NumberFormatException` and obscures the useful fact that the upstream service sent `503`.

```java
package com.example.quotes;

import java.io.IOException;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

public final class NaiveQuoteGateway {
    private final HttpClient client;

    public NaiveQuoteGateway(HttpClient client) {
        this.client = client;
    }

    public long readPrice(HttpRequest request)
            throws IOException, InterruptedException {
        return Long.parseLong(
                client.send(request, HttpResponse.BodyHandlers.ofString())
                        .body().trim()); // Wrong: parses even a 503 body.
    }
}
```

Fix the contract before adding more ways to make the call. This endpoint promises exactly `200 OK` and a nonnegative integer in cents; not every `2xx` response satisfies that contract. A `204 No Content`, for example, supplies no price. Keep the actual status in a typed exception, so callers do not have to parse an exception message to find it.

```mermaid
flowchart TD
    A["Send quote request"] -->|"Reply received"| B["Check status"]
    A -->|"Call fails"| C["Propagate call failure"]
    B -->|"Not 200"| D["Keep upstream status"]
    B -->|"200"| E["Parse cents"]
    E -->|"Invalid"| F["Report invalid quote"]
    E -->|"Valid"| G["Return price"]
```
1. `Send quote request` waits for a response. When a reply is read successfully, move to `Check status`; if sending, reading, or waiting fails, `Propagate call failure` without pretending there was a usable reply.
2. `Check status` takes the `Not 200` branch to `Keep upstream status`, preserving the actual status without parsing the body as a price.
3. On `200`, `Check status` moves to `Parse cents`, which interprets the body according to the quote contract.
4. `Parse cents` takes the `Invalid` branch to `Report invalid quote` if the body is not a nonnegative integer that fits in a `long`.
5. On `Valid`, `Parse cents` moves to `Return price`, giving checkout a value in cents.

```java
package com.example.quotes;

import java.io.IOException;

public final class UpstreamStatusException extends IOException {
    private final int statusCode;

    public UpstreamStatusException(int statusCode) {
        super("Quote service returned HTTP " + statusCode);
        this.statusCode = statusCode;
    }

    public int statusCode() {
        return statusCode;
    }
}
```

```java
package com.example.quotes;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Objects;

public final class QuoteGateway {
    private final HttpClient client;
    private final URI quoteUri;

    public QuoteGateway(HttpClient client, URI quoteUri) {
        this.client = Objects.requireNonNull(client);
        this.quoteUri = Objects.requireNonNull(quoteUri);
    }

    public long standardQuote() throws IOException, InterruptedException {
        return parse(client.send(request(), bodyHandler()));
    }

    HttpRequest request() {
        return HttpRequest.newBuilder(quoteUri)
                .timeout(Duration.ofMillis(800))
                .header("Accept", "text/plain")
                .GET()
                .build();
    }

    HttpResponse.BodyHandler<String> bodyHandler() {
        return info -> info.statusCode() == 200
                ? HttpResponse.BodySubscribers.ofString(StandardCharsets.UTF_8)
                : HttpResponse.BodySubscribers.replacing("");
    }

    long parse(HttpResponse<String> response) throws IOException {
        if (response.statusCode() != 200) { // Check before interpreting the body.
            throw new UpstreamStatusException(response.statusCode());
        }

        try {
            long cents = Long.parseLong(response.body().trim());
            if (cents < 0) {
                throw new IOException("Quote must not be negative");
            }
            return cents;
        } catch (NumberFormatException failure) {
            throw new IOException("Quote is not a valid price in cents", failure);
        }
    }
}
```

A `BodySubscriber<T>` consumes the body chunks and makes the result of type `T` available. Here, the handler chooses a string subscriber on `200`. On any other status it chooses a subscriber that discards the body and returns an empty string. Discarding still reads the bytes; it avoids holding an error page in memory, but it does not make an oversized or slow error body free. If reading that body fails, the call can still fail before `parse` sees the status.

The gateway lets `InterruptedException` leave the method. An interrupt is a thread's signal that its current operation should stop waiting. Do not turn that signal into a fallback price and continue as if the request had completed. If a layer cannot propagate the checked exception, it should normally restore the interrupt flag with `Thread.currentThread().interrupt()` before translating the failure.

**Key points**
- An HTTP error status is a response, not an exception thrown by `send` solely because of the status.
- Validate the endpoint's exact success contract before interpreting the body.
- Discarding a body avoids buffering it; it does not avoid reading it.
- Preserve interruption so the caller can stop work.

## Under the Hood

The public API defines the behavior you can rely on. OpenJDK 25 supplies one implementation, with internal classes in `jdk.internal.net.http`. Those classes are useful when debugging, but they are not APIs your application should import.

At startup, `HttpClient.Builder.build()` creates the client and its bookkeeping. `HttpClientImpl` holds shared state such as a `ConnectionPool` for idle HTTP/1.1 connections and a selector manager. A selector lets one thread watch many network channels for readiness: it can find which channels have bytes to read or room to write without parking one network thread per socket. Building the client does not contact the quote service. There is not yet a request address to connect to.

```mermaid
sequenceDiagram
    participant App as Checkout
    participant Client as Client
    participant Selector as Selector manager
    participant Server as Quote service
    participant Handler as Body handler
    participant Body as Body subscriber
    App->>Client: Send request
    Note over Client,Selector: Monitor channel readiness as needed
    Client->>Server: Send GET with request target and headers
    Server-->>Client: Send response bytes, starting with status and headers
    Note over Client,Server: Body bytes may arrive with the headers or later
    Client->>Handler: apply(ResponseInfo)
    Handler-->>Client: Return selected subscriber
    Client->>Body: onSubscribe
    Body->>Client: Request items through the subscription
    loop As data and demand allow
        Client->>Body: onNext with a list of byte buffers
    end
    Client->>Body: onComplete at end of body
    Body-->>Client: Body stage completes with text or replacement
    Client-->>App: Return response
```
1. `Checkout` sends the request through `Client`, which tracks the operation separately from other calls. The selector manager monitors channel readiness as needed; it is not a separate registration step that every request must perform before sending.
2. The client sends the `GET` request. The status and headers come first in the response, but the client may read body bytes alongside them. The server does not wait for the local subscriber to be set up.
3. After parsing the status and headers, the client calls `BodyHandler.apply` with `ResponseInfo` and subscribes the selected `BodySubscriber`.
4. The subscriber requests items through its subscription. The client delivers lists of byte buffers as data and demand allow and signals successful end of body with `onComplete`.
5. For this gateway, the body stage yields decoded text on `200` or the empty replacement string on other statuses. The client returns the response, and the gateway parses the text as a price only on `200`.

**1. Starting the request.** `HttpClientImpl.send` starts the client's asynchronous machinery and waits for its result. Sending creates request-specific state in `MultiExchange`, which manages the exchanges needed for one logical request, including redirects if enabled. An `Exchange` represents an individual attempt to obtain a response. The client's shared state survives this request; the attempt state does not become a permanent client setting.

**2. Obtaining a connection.** If an eligible connection exists, OpenJDK can reuse it. For HTTP/1.1, that can mean taking an idle connection from `ConnectionPool`; traffic on that connection is not multiplexed by this client. HTTP/2 instead has *streams*: separate request and response conversations that can share one connection at the same time. If there is no suitable connection, the client must connect. For HTTPS it must also perform the TLS handshake. A reused HTTPS connection skips both steps.

**3. Advancing network work.** The selector manager watches socket-channel readiness. The client also uses an executor, which runs submitted tasks, to do asynchronous work. When you do not supply an executor, the implementation manages one. The thread waiting in `send` is not responsible for driving every network read. Conversely, `sendAsync` does not make the network self-running: it returns a `CompletableFuture<HttpResponse<T>>` so other threads can advance the work while your caller does something else. A future is a handle for a result or failure that may arrive later.

**4. Selecting and feeding the subscriber.** After parsing the status and headers, the client calls `BodyHandler.apply` with an `HttpResponse.ResponseInfo`. It then feeds the selected `BodySubscriber` through the `Flow.Subscriber` interface. The subscriber gets a `Flow.Subscription` in `onSubscribe` and asks for items with `request`. Each `onNext` item is a `List<ByteBuffer>`, not a line of text or a complete JSON value. Buffer boundaries are transport details, so even one UTF-8 character can span chunks. Use the built-in subscriber implementations unless you need a custom one, but have the handler create a fresh subscriber for each response.

**5. Completing the result.** The client uses the completion stage returned by `BodySubscriber.getBody()` to obtain the body value. A string subscriber completes after the whole body is read. An input-stream subscriber completes with an `InputStream` that you read later; a successful return from `send` then does not prove the entire body arrived. With `sendAsync`, the body handler makes the same distinction, but it determines when the returned future can complete rather than when the calling thread stops waiting.

### See It Yourself

Run the `QuoteDemo` from the last section against the local endpoint shown there. Enable the JDK client's request, header, and connection-related logging by passing the property at launch:

```bash
java -Djdk.httpclient.HttpClient.log=requests,headers,channel \
  -cp out com.example.quotes.QuoteDemo http://127.0.0.1:8087/quotes/standard
```

Compare the request and response records with the sequence diagram. To see the body handoff, set a breakpoint on `return info ->` inside `QuoteGateway.bodyHandler()` to watch the handler being created, then step into the lambda or set a breakpoint inside it to watch the handler being applied. Only the second breakpoint has response status available. To observe reuse, make two calls through the same client to a server that keeps the connection open. Do not enable header logging indiscriminately in production: headers can carry credentials.

**Key points**
- Building a client starts its shared machinery; it does not open a connection to the endpoint.
- The selector watches network readiness while the executor runs asynchronous tasks.
- The body handler sees status and headers before choosing a subscriber.
- The subscriber decides whether completion means body data is buffered or a stream is ready to read.

## Decide What Happens Under Load

A slow dependency turns one outbound request into many concurrent ones. When each request takes longer, more requests stay in flight at the same arrival rate. That consumes sockets, memory, and work on the quote service. Asynchronous calls can free callers from waiting on a thread; they do not reduce the number of requests the dependency must serve.

Give each downstream call a budget smaller than the time you can spend serving the incoming checkout request. The `800 ms` request timeout in `QuoteGateway` is an example, not a production recommendation. It is distinct from the `300 ms` connect timeout, and neither is a substitute for a deadline on the full checkout operation. In particular, do not assume that the request timeout bounds later reads from a body returned as an `InputStream`.

Put a concurrency limit at the gateway if checkout should stop adding work when its quote service is slow. A semaphore represents a fixed number of permits. This example tries to acquire one without waiting, so overload produces an immediate failure instead of a queue that consumes the checkout deadline. Share one instance of this wrapper per application instance for the limit to apply across callers.

```mermaid
flowchart TD
    A["Quote call"] --> B["Try permit"]
    B -->|"None available"| C["Report local overload"]
    B -->|"Permit acquired"| D["Start async call"]
    D -->|"Setup throws RuntimeException"| E["Release and rethrow"]
    D -->|"Call settles"| F["Parse or propagate"]
    F --> G["Release permit"]
    G --> H["Complete caller result"]
```
1. A `Quote call` reaches `Try permit` before sending anything to the quote service.
2. If no permit is available, `Report local overload` fails the caller without starting an HTTP request.
3. If a permit is acquired, `Start async call` begins the request while holding that permit.
4. If setup throws a `RuntimeException` synchronously, `Release and rethrow` returns the permit and rethrows that exception.
5. When the `Call settles`, `Parse or propagate` interprets a successful HTTP exchange or keeps the asynchronous failure.
6. `Release permit` makes the slot available once the tracked exchange and parsing have finished.
7. `Complete caller result` exposes that outcome without making the release depend on whether the caller cancels its own view of the result.

```java
package com.example.quotes;

import java.io.IOException;
import java.net.http.HttpClient;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;

public final class LimitedAsyncQuotes {
    private final HttpClient client;
    private final QuoteGateway gateway;
    private final Semaphore permits;

    public LimitedAsyncQuotes(
            HttpClient client, QuoteGateway gateway, int maxInFlight) {
        if (maxInFlight < 1) {
            throw new IllegalArgumentException("maxInFlight must be positive");
        }
        this.client = Objects.requireNonNull(client);
        this.gateway = Objects.requireNonNull(gateway);
        this.permits = new Semaphore(maxInFlight);
    }

    public CompletableFuture<Long> standardQuote() {
        if (!permits.tryAcquire()) {
            return CompletableFuture.failedFuture(
                    new RejectedExecutionException("Quote limit reached"));
        }

        try {
            CompletableFuture<Long> parsed = client
                    .sendAsync(gateway.request(), gateway.bodyHandler())
                    .thenApply(response -> {
                        try {
                            return gateway.parse(response);
                        } catch (IOException failure) {
                            throw new CompletionException(failure);
                        }
                    });

            CompletableFuture<Long> callerResult = new CompletableFuture<>();
            parsed.whenComplete((price, failure) -> {
                permits.release();
                if (failure == null) {
                    callerResult.complete(price);
                } else {
                    callerResult.completeExceptionally(failure);
                }
            });
            return callerResult;
        } catch (RuntimeException failure) {
            permits.release();
            throw failure;
        }
    }
}
```

The caller receives a separately constructed future. Canceling it neither skips internal cleanup nor asks the HTTP client to abort the exchange. Do not use `copy()` for this isolation: with the default JDK client, `cancel(true)` on a derived future can attempt to cancel the exchange. Even an abort attempt does not prove that the server stopped or that it never acted on the request.

The non-async `thenApply` continuation, which transforms a completed result, may run on the thread that completes the preceding stage. Parsing a few digits is appropriate there. A blocking database query or expensive computation is not. If the result needs costly work, assign it to an explicitly chosen executor and give that work its own capacity limit.

A second memory failure is easy to miss: a server that normally sends four digits can send a huge `200` response. `ofString()` and the equivalent string subscriber buffer the full body. An `Accept` header is a preference, not a byte limit. If this endpoint is outside your control, enforce an actual byte cap. Here is the bounded read for the same text format. It uses a streaming body, so it must also close the stream on every path.

```java
package com.example.quotes;

import java.io.IOException;
import java.io.InputStream;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;

public final class BoundedQuoteBody {
    private static final int MAX_BYTES = 64;

    private BoundedQuoteBody() {
    }

    public static String read(HttpClient client, HttpRequest request)
            throws IOException, InterruptedException {
        HttpResponse<InputStream> response =
                client.send(request, HttpResponse.BodyHandlers.ofInputStream());

        try (InputStream body = response.body()) {
            if (response.statusCode() != 200) {
                throw new UpstreamStatusException(response.statusCode());
            }
            byte[] bytes = body.readNBytes(MAX_BYTES + 1); // Detect overflow.
            if (bytes.length > MAX_BYTES) {
                throw new IOException("Quote body exceeds 64 bytes");
            }
            return new String(bytes, StandardCharsets.UTF_8);
        }
    }
}
```

The extra byte distinguishes a body of exactly 64 bytes from a longer one. This bounds what the helper accumulates for conversion, not every buffer used by the transport. It also bounds bytes, not time: a peer can send fewer than 65 bytes and then stall. If you adopt this approach, arrange for a deadline to close the stream on a stalled read. Closing a body before consuming it may also prevent reuse of that HTTP/1.1 connection. Do not pay that cost reflexively for endpoints with a trustworthy, small response contract.

**Key points**
- Set connection and request timeouts for different failure modes.
- Cap concurrent calls before sending them; async execution does not impose that cap.
- A byte limit protects memory, while a read deadline protects time.
- Treat cancellation as a local control signal, not proof the server stopped.

## What the Java HTTP Client Is NOT

```mermaid
flowchart TD
    A["HTTP client"] --> B["Application decides meaning"]
    A --> C["Application decides retry"]
    A --> D["Application admits work"]
```
1. The `HTTP client` performs the exchange; `Application decides meaning` means checkout determines whether the status and body satisfy the quote contract.
2. The `HTTP client` reports outcomes; `Application decides retry` means checkout determines whether another attempt is safe and fits the remaining budget.
3. The `HTTP client` moves bytes; `Application admits work` means checkout controls how much work it starts before those bytes move.

### Not an application protocol or a data mapper

HTTP says what `200` and `503` mean at the protocol level. It does not say whether a `200` reply contains a price, whether that price is in cents, or whether a `404` is a missing delivery option or the wrong URL. Those are choices in the quote endpoint's contract.

The JDK client does not turn a body into a domain object without your code. For a JSON endpoint, choose a body representation, pass it to a JSON parser, and validate the resulting fields. Use a higher-level client when your application needs shared message conversion or framework integration. Keep the JDK client when you want direct control of the transport choices and the application contract is small.

### Not a retry policy

A retry is another attempt after a failure. A connection error, a timeout, and a `503` can all be reasons to consider a retry, but none proves the server did no work. A timeout can happen after the server processes a request but before the response reaches checkout. An idempotent operation is one whose intended server-side effect is the same if repeated. A correctly implemented quote lookup is safe to repeat because it is read-only; a charge operation is not safe to repeat merely because the client timed out.

The implementation can make additional transport attempts in some circumstances. That is not your business retry policy. If you add retries, limit them, leave room for their delays in the original deadline, and use jitter, a small random variation in delay, to avoid many callers retrying at the same instant. Do not retry local overload immediately: the semaphore rejected the call because there was no room.

### Not a capacity limit

A connection pool reuses transport resources. It does not express how much work your quote service can handle. HTTP/2 makes that difference especially clear: one connection can carry multiple requests simultaneously. Counting connections is not the same as counting calls.

Measure elapsed call time, response statuses, timeouts, and local rejections separately. A rising count of `503` replies tells you more calls are receiving an unavailable response. Check upstream and intermediary telemetry before attributing those replies to the quote application. Rising local rejections tell you checkout is protecting the dependency from more work. Pick the permit count from the capacity you have measured and the number of checkout instances that share it, not from the size of a thread pool.

**Key points**
- The client delivers status, headers, and body; your gateway defines their meaning.
- Retrying requires both a safe operation and time left in the original budget.
- Connection reuse, request concurrency, and dependency capacity are different things.

## Putting It All Together

Start with the synchronous gateway for one small quote request. Use the asynchronous variant if checkout has independent work to overlap and you can state how that work is limited. In either case, keep the same status and payload checks. Changing how you wait should not change what counts as a valid quote.

```mermaid
flowchart LR
    A["Check argument count"] -->|"One argument"| B["Create client"]
    B --> C["Parse URI and construct gateway"]
    C -->|"Gateway ready"| D["Read standard quote"]
    C -->|"Setup fails"| F["Close client during unwinding"]
    D -->|"Valid quote"| E["Print cents"]
    D -->|"Quote fails"| F
    E --> G["Close client on normal exit"]
    F --> H["Propagate failure out of main"]
```
1. The demo checks that it received one argument, then creates the client as a try-with-resources resource.
2. Inside that scope, it parses the endpoint URI and passes it and the client to the gateway constructor.
3. The gateway checks the response status and payload. On success, the demo prints the price and closes the client on normal exit.
4. If gateway setup or the quote call fails after the client was created, try-with-resources closes the client before the failure leaves `main`.

```java
package com.example.quotes;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;

public final class QuoteDemo {
    private QuoteDemo() {
    }

    public static void main(String[] args)
            throws IOException, InterruptedException {
        if (args.length != 1) {
            throw new IllegalArgumentException("Pass the quote endpoint URL");
        }

        try (HttpClient client = QuoteClients.create()) {
            QuoteGateway quotes = new QuoteGateway(client, URI.create(args[0]));
            System.out.printf("Standard delivery: %d cents%n", quotes.standardQuote());
        }
    }
}
```

This local fixture uses the JDK's `HttpServer` to produce three deliberately different replies. It is a test endpoint, not a model for running a production server. It binds only to the loopback address, which is reachable from your machine but not exposed on a network interface for other hosts.

```java
package com.example.quotes;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public final class QuoteFixture {
    private QuoteFixture() {
    }

    public static void main(String[] args) throws IOException {
        HttpServer server = HttpServer.create(
                new InetSocketAddress("127.0.0.1", 8087), 0);
        server.createContext("/quotes/standard",
                exchange -> reply(exchange, 200, "499\n"));
        server.createContext("/quotes/unavailable",
                exchange -> reply(exchange, 503, "0\n"));
        server.createContext("/quotes/invalid",
                exchange -> reply(exchange, 200, "free\n"));
        server.start();
    }

    private static void reply(HttpExchange exchange, int status, String text)
            throws IOException {
        byte[] body = text.getBytes(StandardCharsets.UTF_8);
        try (exchange) {
            exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
            exchange.sendResponseHeaders(status, body.length);
            try (OutputStream output = exchange.getResponseBody()) {
                output.write(body);
            }
        }
    }
}
```

Put each public class in its own file under `src/com/example/quotes`. Compile the examples, then start the fixture in one terminal:

```bash
javac --add-modules jdk.httpserver -d out src/com/example/quotes/*.java
java --add-modules jdk.httpserver -cp out com.example.quotes.QuoteFixture
```

Run the three cases from another terminal:

```bash
java -cp out com.example.quotes.QuoteDemo http://127.0.0.1:8087/quotes/standard
java -cp out com.example.quotes.QuoteDemo http://127.0.0.1:8087/quotes/unavailable
java -cp out com.example.quotes.QuoteDemo http://127.0.0.1:8087/quotes/invalid
```

The first command prints `Standard delivery: 499 cents`. The second fails with `UpstreamStatusException` carrying `503`, even though its body could be parsed as zero. The third fails with an `IOException` for an invalid price, even though the service returned `200`. Stop the fixture and run the first command again to see the difference between a failed connection and an unsuccessful HTTP reply.

That distinction is what makes the gateway useful to checkout. You can record a `503` as an upstream response, a failed connection as a transport problem, and a bad `200` body as a contract violation. The customer may see the same “delivery quote unavailable” message for all three, but the engineer investigating the incident should not have to guess which one happened.

**Key points**
- Keep the shared client alive for the application's work and close it at shutdown.
- Exercise successful replies, unsuccessful statuses, and invalid success bodies separately.
- Make async execution, retries, and streaming explicit choices, not default additions.
