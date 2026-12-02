# TCP/IP, Ports and Sockets

Your Java service starts on your laptop, but the client gets `Connection refused`. The request never reaches your controller. Before you change the route or the request body, you need to answer a simpler question: was there anything accepting connections at the address the client called?

You find that the service is waiting on `127.0.0.1:9090`, but the client is trying `127.0.0.1:8080`. The address `127.0.0.1` means this machine. The number after the colon is the port: it helps the operating system direct incoming network traffic to the right place. You correct the port, and the client connects.

Then you run the same service on a second machine. It still works when called from that machine, but not from your laptop. The service is listening only on its own loopback address, an address that traffic from another machine cannot reach. The port is right this time; the address the service chose to listen on is not.

Both failures happen before the server can read a request. Once you can separate finding a machine, reaching a listener, and exchanging bytes on a connection, you know which evidence to collect instead of changing application code at random.

**TCP/IP is a family of network protocols in which IP addresses and routes packets, while TCP uses ports to establish connections and deliver ordered byte streams through endpoints that applications access as sockets.**

## Find the Right Endpoint

A network protocol is a set of rules for exchanging data. The Internet Protocol, or IP, puts a source address and a destination address on each packet, a unit of data sent across a network. The sending operating system uses a routing table, a set of rules for choosing where to send a packet next. On a path between networks, routers make their own forwarding decisions. IP does not promise that every packet arrives or that packets arrive in the order they were sent.

The Transmission Control Protocol, or TCP, runs on top of IP. TCP adds a source port and a destination port to its part of the packet. A port is a number, not a process or a physical connector. An address gets traffic to a network destination; the transport protocol and port help the receiving operating system decide which endpoint should get it.

A socket is the operating system endpoint your program uses for network communication. In Java, `ServerSocket` represents a TCP listener: it waits for new connections at a local address and port. A `Socket` represents a connection once it has been established. The distinction explains why one listener on port `9090` can serve many clients without opening a new listening port for each one.

```mermaid
flowchart LR
    A["Client socket"] --> B["IP destination"]
    B --> C["TCP listener on 9090"]
    C --> D["Connected server socket"]
```

1. The **Client socket** initiates a connection to a destination address and TCP port. The operating system normally chooses a local source port if the client did not specify one.
2. The **IP destination** guides delivery to the receiving machine. For `127.0.0.1`, the operating system delivers the traffic locally without sending it through a physical network adapter.
3. The **TCP listener on 9090** is the endpoint that can receive a new connection for that destination address and port. A listener on `8080` would not match.
4. The **Connected server socket** is the endpoint the application uses to read and write bytes for this client. The listener stays available for new connections.

Within TCP, an established connection is identified by four values: local address, local port, remote address, and remote port. Suppose two clients on the same machine connect to `127.0.0.1:9090`. If one uses source port `51840` and the other uses `51841`, the server can distinguish their traffic even though both connections have local port `9090`. Those source ports are examples, not values your client should expect.

To *bind* a socket is to associate it with a local address and port. Binding a listener to `127.0.0.1` is a good default for a local exercise: other machines cannot connect to it. Binding to `0.0.0.0` means accepting connections addressed to any of the machine's local IPv4 addresses, subject to routing and traffic rules. `0.0.0.0` is a bind address, not an address you should tell a remote client to call. The client uses a specific reachable address.

**Key points**
- IP addresses guide packet delivery; TCP ports help select an endpoint at the destination.
- A listening socket accepts new connections; a connected socket carries one conversation.
- Many TCP connections can share the server's local port because their remote endpoints differ.

## Build a Two-Way Connection

Start with a protocol small enough to see in one terminal. A client sends the four characters `PING` followed by a newline. The server returns `PONG` followed by a newline, or `ERROR` followed by a newline for an unrecognized request. A *frame* is one application message within the byte stream. Here each frame ends at a newline. That is a rule we chose, not a feature of TCP.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: Connect to port 9090
    C->>S: Send PING and newline
    S-->>C: Send PONG and newline
    par Server after writing the reply
        S->>S: Close accepted socket
    and Client after reading the reply
        C->>C: Close client socket
    end
```

1. The **Client** connects to the **Server** on port `9090`. At this point, the connection exists but no application request has been sent.
2. The **Client** sends `PING` and a newline. The **Server** reads through the newline so it knows where the request ends.
3. The **Server** sends `PONG` and a newline. The **Client** reads through the reply delimiter rather than waiting for the server to close.
4. The **Client** closes its socket after reading the reply. The **Server** also closes its connected socket after writing the reply, independently of the client's close. Neither action closes the server's listener.

The server uses a bounded frame reader. It examines at most one byte beyond the payload limit so it can tell the difference between a legal frame at the limit and an oversized one. It rejects an incomplete frame if the peer closes before sending the newline. The exercise uses US-ASCII, an encoding in which each supported character takes one byte.

```java
package com.example.sockets;

import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

public final class LineFrames {
    private static final int MAX_PAYLOAD_BYTES = 64;

    private LineFrames() {
    }

    public static String read(InputStream input) throws IOException {
        byte[] payload = new byte[MAX_PAYLOAD_BYTES];
        int length = 0;
        while (true) {
            int nextByte = input.read();
            if (nextByte == -1) {
                throw new EOFException("Peer closed before the newline");
            }
            if (nextByte == '\n') {
                return new String(payload, 0, length, StandardCharsets.US_ASCII);
            }
            if (length == payload.length) {
                throw new IOException("Frame exceeds 64 payload bytes");
            }
            if (nextByte < 0x20 || nextByte > 0x7e) {
                throw new IOException("Expected printable ASCII");
            }
            payload[length++] = (byte) nextByte;
        }
    }

    public static void write(OutputStream output, String payload) throws IOException {
        if (payload.length() > MAX_PAYLOAD_BYTES) {
            throw new IOException("Frame exceeds 64 payload bytes");
        }
        for (int index = 0; index < payload.length(); index++) {
            char character = payload.charAt(index);
            if (character < 0x20 || character > 0x7e) {
                throw new IOException("Expected printable ASCII");
            }
        }
        output.write((payload + "\n").getBytes(StandardCharsets.US_ASCII));
        output.flush();
    }
}
```

The server binds once and calls `accept()` in a loop. `accept()` blocks, meaning the calling thread waits until a connection is available or the call fails. The try-with-resources statement closes each accepted connection, even if reading or writing fails. Catching connection errors inside the loop keeps one bad request from closing the listener.

```java
package com.example.sockets;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;

public final class PingServer {
    public static void main(String[] args) throws IOException {
        try (ServerSocket listener = new ServerSocket()) {
            listener.bind(new InetSocketAddress("127.0.0.1", 9090));
            System.out.println("Listening on " + listener.getLocalSocketAddress());

            while (true) {
                Socket connection = listener.accept();
                try (connection) {
                    connection.setSoTimeout(2_000);
                    var input = new BufferedInputStream(connection.getInputStream());
                    String request = LineFrames.read(input);
                    LineFrames.write(connection.getOutputStream(),
                            "PING".equals(request) ? "PONG" : "ERROR");
                } catch (IOException failure) {
                    System.err.println("Connection failed: " + failure.getMessage());
                }
            }
        }
    }
}
```

The client sets two separate timeouts. The first limits how long `connect()` waits to establish the connection. The second limits how long a blocking read waits for data. Neither is a deadline for the whole exchange: an operation can make several reads, and each can wait separately.

```java
package com.example.sockets;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;

public final class PingClient {
    public static void main(String[] args) throws IOException {
        int port = args.length == 0 ? 9090 : Integer.parseInt(args[0]);
        String request = args.length < 2 ? "PING" : args[1];

        try (Socket connection = new Socket()) {
            connection.connect(new InetSocketAddress("127.0.0.1", port), 1_000);
            connection.setSoTimeout(2_000);
            LineFrames.write(connection.getOutputStream(), request);
            var input = new BufferedInputStream(connection.getInputStream());
            System.out.println(LineFrames.read(input));
        }
    }
}
```

Put the three source files under `src/com/example/sockets` and compile them together. Run the server in the first terminal:

```bash
javac -d out src/com/example/sockets/*.java
java -cp out com.example.sockets.PingServer
```

In a second terminal, the first command prints `PONG`, and the second prints `ERROR`. The third fails to connect if nothing listens on port `9091`. Notice where the last two outcomes differ: `ERROR` is a reply from the application, while a connection failure means the application exchange never began.

```bash
java -cp out com.example.sockets.PingClient
java -cp out com.example.sockets.PingClient 9090 HELLO
java -cp out com.example.sockets.PingClient 9091
```

This is a teaching server, not an alternative to an HTTP server. It shows exactly what your code agrees to send and when it agrees to stop reading. It also handles just one connection at a time, which makes its behavior easy to observe and its failure under load easy to reproduce.

**Key points**
- Calling `connect()` establishes a TCP connection; sending the first request is a separate operation.
- TCP carries bytes; the application defines where each message ends.
- A connect timeout and a read timeout cover different waits; neither bounds the whole exchange.

## Under the Hood

Before a client connects, the server calls `new ServerSocket()` and then `bind()`. The Java object provides the application interface. Binding establishes the local listening endpoint in the operating system's kernel, the part of the operating system that manages resources such as sockets and network traffic. The listener occupies that endpoint until it is closed. If another listener already owns the same address and port under ordinary exclusive binding, `bind()` fails instead of silently taking over.

In this example, TCP uses the ordinary three-way *handshake*, and the client waits for `connect()` to return before sending its request. The messages carry flags, which are bits in the TCP header. `SYN` starts the exchange and announces an initial sequence number. `ACK` acknowledges sequence numbers from the peer. A sequence number identifies a position in TCP's numbering space, which lets each side track the stream it receives.

```mermaid
sequenceDiagram
    participant C as Client Java
    participant CT as Client TCP
    participant ST as Server TCP
    participant S as Server Java
    S->>ST: Bind and listen on 9090
    S->>ST: Wait in accept
    C->>CT: Connect to 127.0.0.1 port 9090
    CT->>ST: SYN
    ST-->>CT: SYN ACK
    CT-)ST: Send final ACK
    par Client side established
        CT-->>C: Connect returns
    and Server processes final ACK and makes connection available
        ST-->>S: Accept returns connected socket
    end
```

1. **Server Java** calls `ServerSocket.bind()`. **Server TCP** has a listener for the local address and port before the client starts.
2. **Server Java** calls `ServerSocket.accept()`. If there is no completed connection to take, that application thread waits. It does not run a Java loop checking for packets.
3. **Client Java** calls `Socket.connect()`. **Client TCP** selects a local endpoint as needed and starts the handshake for the requested destination.
4. **Client TCP** sends `SYN` to **Server TCP**, announcing the client's initial sequence number.
5. **Server TCP** answers with `SYN ACK`. It acknowledges the client's `SYN` and announces the server's own initial sequence number.
6. **Client TCP** sends `ACK` to **Server TCP**, acknowledging the server's `SYN`. When the server processes that acknowledgment, it can make the established connection available to `accept()`.
7. **Client TCP** allows `connect()` to return successfully to **Client Java** when the client side has established the connection. That result does not depend on the server application having called or returned from `accept()`.
8. **Server TCP** supplies the connected endpoint to **Server Java**, which receives it as a new `Socket`. The last two return arrows show the outcomes on each side, not a guaranteed scheduling order between the Java threads.

The kernel can do this work while the Java server is busy with a previous client. The kernel can track handshakes in progress and queue completed connections for the application to accept. With SYN cookies, it can answer the initial SYN without saving per-connection state. The exact queues and their limits depend on the operating system. A successful client `connect()` means the client-side TCP connection is established. It does not prove that the server processed the final ACK, returned from `accept()`, or started handling the request.

When the client writes `PING\n`, Java passes the bytes to the operating system. A *buffer* is memory that temporarily holds data; a successful write can mean the bytes have entered a local send buffer, not that the remote application has read them. TCP can split or combine writes into segments, the units of TCP data carried in IP packets. On the receiving side, TCP uses sequence numbers to put bytes in order and detect gaps and duplicates. If data is lost, the sender can retransmit it. If the connection cannot recover, the application gets a failure rather than a promise that the exchange will finish.

The receiving kernel places available bytes in a receive buffer. Java reads from it through the socket's `InputStream`. The server's `BufferedInputStream` can pull several bytes into Java memory in one read from the socket, even though `LineFrames` examines them one at a time. Neither buffer knows that `PING` is a command. Only `LineFrames` knows to stop at a newline.

Acknowledgment is also narrower than it sounds. A TCP acknowledgment tells the sender what the receiving TCP stack has received in sequence. It does not tell the sender that Java read the bytes, parsed a request, or saved anything to a database. In this exercise, `PONG` is the application-level evidence that the server understood `PING`.

Closing a connected socket releases the local application resource. In an orderly TCP shutdown, a side sends `FIN`, a flag meaning it has no more bytes to send. The peer can read any preceding bytes before its stream reports end-of-stream, represented by `-1` from `InputStream.read()`. An abortive end, such as a TCP reset, can instead surface as an I/O error. Closing the accepted socket does not close the listener because they are separate endpoints with separate jobs.

### See It Yourself

On Linux, `ss` inspects socket state. With `PingServer` running, the first command lists a TCP listener on `9090`. To see an established connection long enough to inspect it, run the second and third commands in another Bash terminal. Bash opens a TCP connection on file descriptor `3`, a number the shell uses to refer to the open socket, but sends no request. Run the `ss` inspection immediately: the server's read timeout is two seconds. The last line releases the shell's descriptor.

```bash
ss -ltn 'sport = :9090'
exec 3<>/dev/tcp/127.0.0.1/9090
ss -tn state established '( sport = :9090 or dport = :9090 )'
exec 3>&-
```

To watch the call order in Java, set one breakpoint on `listener.accept()` and another on `LineFrames.read(input)` in `PingServer`. Pause at the first breakpoint before stepping into `accept()`, then run the client. The listener is already bound, so the client can connect while that line is paused. Resume from the `accept()` breakpoint, then resume again when the `LineFrames.read(input)` breakpoint is hit so the server can read and reply. If you leave it paused past the client's read timeout, you can see a successful connect followed by a failed read.

**Key points**
- The kernel manages the handshake and queues connections; `accept()` gives Java a connected socket.
- TCP acknowledges bytes, not business actions or application replies.
- The bytes returned by a read need not match the boundaries of any write.

## Diagnose Failures and Bound the Work

Start with the last operation that succeeded. If the server cannot bind, inspect the local listening sockets and the configured bind address. If the client cannot connect, investigate the destination address and port, routing, and any firewall rules that allow or block traffic. If it connects but cannot read a reply, inspect what the application sent and what the receiver is still waiting for. Do not start by increasing all the timeouts; first identify the wait.

```mermaid
flowchart TD
    A{"Server bound its socket?"} -->|No| B["Check local address and listeners"]
    A -->|Yes| C{"Client connected?"}
    C -->|No| D["Check destination and network path"]
    C -->|Yes| E{"Client read a complete reply?"}
    E -->|No| F["Check framing and server progress"]
    E -->|Yes| G["Interpret the application reply"]
```

1. **Server bound its socket?** Ask this first because there is no service listener until the server binds successfully.
2. If no, **Check local address and listeners**. If the bind address is not a wildcard, verify that it is assigned locally. Check whether another listener already holds a conflicting endpoint.
3. If yes, ask **Client connected?** Test from the machine where the failing client actually runs. A successful loopback test says nothing about the path from a remote client.
4. If no, **Check destination and network path**. Confirm the client uses the intended address and TCP port, then distinguish a quick rejection from a wait that expires.
5. If yes, ask **Client read a complete reply?** A connection is not enough; the client must receive exactly what its message parser needs.
6. If no, **Check framing and server progress**. The server might be waiting for a newline, serving another connection, or unable to finish its reply.
7. If yes, **Interpret the application reply**. `ERROR` is a complete reply in this protocol. Debug the command, not the port.

A refused connection usually means the attempt received an explicit rejection. A reachable machine with no listener at the destination is a common cause. A connect timeout means the handshake did not finish within the allowed time; a device silently dropping traffic is one possible cause. Neither error identifies the exact machine or rule responsible. A read timeout is different again: the client was already connected, but its blocking read did not receive data within the configured wait.

One common mistake is to treat the first successful read as a complete message. Another is to read until the peer closes when the protocol says the peer can keep the connection open. The first may return half a reply. The second can make both sides wait: the receiver is waiting for a close while the sender is waiting for the next command.

```java
package com.example.sockets;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

public final class ReplyReaders {
    private ReplyReaders() {
    }

    public static String readWrong(InputStream input) throws IOException {
        byte[] buffer = new byte[64];
        int count = input.read(buffer); // One read is not one reply.
        return count < 0 ? "" : new String(buffer, 0, count, StandardCharsets.US_ASCII);
    }

    public static String readRight(InputStream input) throws IOException {
        return LineFrames.read(input); // Stop at our delimiter and enforce the limit.
    }
}
```

The server has a second limitation: it reads from an accepted connection before it accepts another. One client that connects and sends nothing holds up every other client until the read times out. A client that sends a byte before each timeout can hold the server longer than two seconds. The frame size limit caps how many bytes the parser will accept, but a size limit and a per-read timeout are not a total request deadline.

A bounded worker pool is one way to keep a few slow clients from stopping all progress. A worker pool manages threads that execute submitted tasks. This pool starts workers as needed, up to its configured limit. The example below caps workers at four and allows eight tasks to wait. When both are full, the accept loop closes the new connection instead of retaining another socket indefinitely. This bounds the application's worker and queue counts; it does not change the kernel's queue limits.

```java
package com.example.sockets;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

public final class BoundedPingServer {
    public static void main(String[] args) throws IOException {
        try (var workers = new ThreadPoolExecutor(
                     4, 4, 0L, TimeUnit.SECONDS, new ArrayBlockingQueue<>(8));
             var listener = new ServerSocket()) {
            listener.bind(new InetSocketAddress("127.0.0.1", 9090));
            while (true) {
                Socket connection = listener.accept();
                try {
                    workers.execute(() -> serve(connection));
                } catch (RejectedExecutionException overloaded) {
                    try (connection) {
                        System.err.println("At capacity; closing connection");
                    } catch (IOException failure) {
                        System.err.println("Close failed: " + failure.getMessage());
                    }
                }
            }
        }
    }

    private static void serve(Socket connection) {
        try (connection) {
            connection.setSoTimeout(2_000);
            var input = new BufferedInputStream(connection.getInputStream());
            String request = LineFrames.read(input);
            LineFrames.write(connection.getOutputStream(),
                    "PING".equals(request) ? "PONG" : "ERROR");
        } catch (IOException failure) {
            System.err.println("Connection failed: " + failure.getMessage());
        }
    }
}
```

Run only one server version at a time because both bind to the same endpoint. Four workers and eight waiting tasks are demonstration values, not sizing advice. Waiting tasks still hold open sockets, and a client's connection can succeed before the application rejects it. In this example, a rejected client sees a closed or failed exchange rather than an application reply. The read timeout does not cover time spent waiting for a worker, and it does not limit writes.

For a real service, choose limits from the amount of work the service can sustain and how long callers can wait. Measure active connections, queue depth, rejections, and timeout counts by operation. Give each request an overall deadline that includes queueing and processing. If you already use a web server, configure and observe its limits rather than writing a socket loop alongside it.

**Key points**
- Locate a failure at bind, connect, read, or application handling before changing configuration.
- Bound frame size, work concurrency, and queue size separately.
- A connection can succeed before the application has capacity to serve it.

## What TCP/IP Is NOT

```mermaid
flowchart LR
    A["Application protocol"] -->|Without TLS| B["TCP byte stream"]
    A -->|With TLS| D["TLS"]
    D --> B
    B --> C["IP packet delivery"]
```

1. The **Application protocol** defines what bytes mean. In the exercise, it turns a byte sequence ending in a newline into a command or reply. It can send its bytes directly over the **TCP byte stream**, as our example does.
2. The **TCP byte stream** delivers ordered bytes between connected endpoints. It uses **IP packet delivery** to carry its segments to the other endpoint.
3. **IP packet delivery** deals with addresses and forwarding; it does not interpret `PING` or know where the command ends.
4. **TLS**, when configured, is an optional layer between the application and TCP. In that arrangement, the application gives its bytes to TLS, and TLS sends protected data over the **TCP byte stream**. The exercise does not configure it.

### Not an Application Protocol

TCP does not define commands, status codes, or message boundaries. `PING` means something only because both programs agree on it. HTTP makes its own agreements about requests and responses; changing a port does not convert one protocol into another. A web client may connect successfully to `PingServer` and still fail because neither side speaks the other's protocol.

### Not Encryption or Identity

A TCP connection does not hide data or prove that you reached the intended application. Transport Layer Security, or TLS, is a separate protocol that can encrypt data, protect it against modification in transit, and authenticate the server when the client verifies its identity correctly. Choosing port `443` does not turn on TLS. Our example stays on loopback and sends clear text; do not adapt it to handle credentials as written.

### Not a Promise of Exactly-Once Work

TCP can suppress duplicate bytes caused by retransmissions within a connection. It cannot prevent an application from repeating an action on a new connection. Imagine a client sends a command to create an order, the server saves it, and the reply never reaches the client. Reconnecting and sending the same command again might create a second order. If repeated attempts must count as one action, the application must recognize the retry and enforce that rule itself.

**Key points**
- TCP delivers bytes, not messages with application meaning.
- TLS is separate from TCP and must be configured and verified.
- Retrying an application operation can repeat its effects even when TCP works correctly.

## Putting It All Together

Revisit the service that failed on `8080`. Its listener was on `9090`, so the client never had a chance to send a request to the right endpoint. Later, the service bound only to `127.0.0.1`, so correcting the port was not enough for a remote client. Those are two different failures, even if both appear to the user as “the API is down.”

```mermaid
flowchart LR
    A["Listener exists"] --> B["Client-side TCP established"]
    B --> C["Server accepts"]
    C --> D["Server reads a complete request"]
    D --> E["Client reads a complete reply"]
```

1. **Listener exists** means the server successfully bound the intended local address and TCP port. Verify this on the server, not from its configuration alone.
2. **Client-side TCP established** means the client TCP stack completed its side of the handshake. This is not an ordering guarantee for the Java return from `connect()`. Test the actual address and port from the client machine.
3. **Server accepts** means the application obtained the connected socket. Request bytes may already be waiting in the kernel.
4. **Server reads a complete request** means the server has read enough bytes to recognize the frame, including its newline.
5. **Client reads a complete reply** means the client has read through the reply delimiter and can interpret the complete frame as `PONG` or `ERROR`.

When your Java service fails in production, use those checkpoints in order. Look for evidence of a listener, a completed connection, an accepted socket, and a complete application request and reply. The last confirmed checkpoint tells you where to look next. It also tells you what not to change: a controller cannot fix a missing listener, and opening a port cannot fix a request that never sends its delimiter.

Use raw sockets when you need to learn the transport or implement a protocol that an existing library does not provide. For a normal Java web service, use an HTTP server and let it manage the sockets and parse the wire format. The socket model still matters: it lets you tell whether your web server is unreachable, waiting for bytes, or running out of capacity to handle the connections it already has.

**Key points**
- Verify the address and port the process actually listens on.
- A successful connection narrows the investigation; it does not prove the server handled the request.
- Work from the last confirmed checkpoint instead of changing unrelated layers.
