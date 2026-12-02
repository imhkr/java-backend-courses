# Logs and journalctl

At 09:41 UTC, the orders service started and began accepting connections on port `8080`. At 10:02, a deployment restarted it. The gateway began returning HTTP `503`, its response when the orders service was unavailable.

You connect to the Linux host and look for an application log file. There isn’t one. The Java process writes to standard output and standard error, two conventional channels for process output. On this host, `systemd`, the program that starts and tracks services, connects those channels to a log collector.

You open the host’s logs and find a line saying the orders service is listening. It looks like evidence against a startup failure, until you check the timestamp: that line belongs to the 09:41 start. Searching for the service name found a true statement about the wrong process.

You narrow the search to the orders service, the current start of the operating system, and the minutes around the deployment. The 10:02 process reports a `BindException`: it could not claim its network address and port. That gives you a concrete next check: see whether another process is listening on that address and port now.

**The systemd journal is a host-local store of records with timestamps and named fields, and `journalctl` is the command-line tool for selecting and reading those records.**

## Start With the Failed Attempt

A *unit* is a named object that `systemd` manages. The unit for this service is `orders-api.service`. A *boot* is one run of the operating system from startup until shutdown or restart. Restarting the Java service starts a new process, not a new boot. An *incident window* is the time range in which you expect to find evidence of the failure.

Think of these as three separate filters. The boot identifies which run of the host you mean. The unit identifies the service. The window distinguishes the failed deployment from an earlier successful start.

```mermaid
flowchart LR
    Host["Host journal"] --> Boot["Selected boot"]
    Boot --> Unit["orders-api.service"]
    Unit --> Window["Incident window"]
    Window --> View["Readable entries"]
```

1. **Host journal** is the records available on the machine you are investigating. Start on the machine that ran the failing process, not the one that merely reported the `503`.
2. **Selected boot** keeps records from one operating-system run. Use the current boot for a live incident unless the host has rebooted since the failure.
3. **orders-api.service** keeps records associated with the service, including relevant messages from `systemd` itself.
4. **Incident window** narrows those records to the minutes around the symptom, so the 09:41 success does not answer what happened at 10:02.
5. **Readable entries** are the selected records in a format you can inspect. The diagram shows how to choose the scope, not the order in which `journalctl` implements its filters.

A common starting point is to jump to the end of the entire journal:

```bash
sudo journalctl -xe  # Wrong starting point: no service or incident scope.
```

The `-e` option jumps to the end in the pager, the interactive viewer used for long output. The `-x` option adds explanatory text for entries that have a catalog description. Neither option identifies which process just failed. On a busy host, newer and unrelated messages can push the useful lines out of view.

Start with a bounded look at the unit, then replace the line limit with the window you want to investigate. Suppose the incident occurred on November 18, 2026, and the machine has not rebooted since:

```bash
sudo journalctl -b -u orders-api.service -n 40 --no-pager

sudo journalctl -b -u orders-api.service \
  --since '2026-11-18 09:58:00 UTC' \
  --until '2026-11-18 10:06:00 UTC' \
  --utc --no-pager  # Match the gateway's time window.
```

Here, `-b` selects the current boot, `-u` selects the unit, and `-n 40` asks for the last 40 matching entries. `--no-pager` writes the result straight to the terminal. The second command specifies UTC both in the bounds it passes in and in the timestamps it prints. `--utc` controls the display; the `UTC` in each bound makes the input unambiguous.

Read the unfiltered severities first. A normal startup message followed by a failure can explain more than the failure alone. Also notice what `-u` buys you: if Java exits before it can log anything, a service-manager message about that exit may still be present. The commands use `sudo` for system-journal access; omit it when your account already has the necessary permission.

**Key points**
- Select the host, boot, unit, and incident window before interpreting a log line.
- `-u` can show service-manager messages as well as application output.
- Read the surrounding entries before narrowing by severity or text.

## Give the Java Service Useful Messages

A log entry should tell the operator what operation failed and what to check next. For a startup failure, `event=server_bind_failed host=127.0.0.1 port=8080 error=BindException` names the operation and the address. It gives you a better next step than a line that says only `Startup failed`.

Give important events a *priority*, the journal’s numeric severity. Lower numbers mean greater urgency: `3` is error and `6` is informational. Standard error is an output channel, not a priority. Under the unit configuration below, this example can reach the journal as informational even though it uses `System.err`:

```java
package com.example.orders;

public final class UnclassifiedBindLog {
    private UnclassifiedBindLog() {
    }

    public static void main(String[] args) {
        System.err.println("event=server_bind_failed port=8080"); // No journal priority is set.
    }
}
```

For a small program written to run under `systemd`, a leading `<3>` on the line can set the priority. The collector strips the prefix from the saved message when priority-prefix parsing is enabled. Here is a complete Java service that logs the successful and failed paths. It uses the JDK HTTP server so you can reproduce the startup behavior without a framework or a database.

```java
package com.example.orders;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.BindException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public final class OrdersApi {
    private OrdersApi() {
    }

    public static void main(String[] args) throws IOException {
        String host = "127.0.0.1";
        int port = Integer.parseInt(args[0]);
        HttpServer server;

        try {
            server = HttpServer.create(new InetSocketAddress(host, port), 0);
        } catch (BindException exception) {
            System.err.printf(
                    "<3>event=server_bind_failed host=%s port=%d error=%s%n", // Set error priority.
                    host, port, exception.getClass().getSimpleName());
            System.exit(1);
            return;
        }

        server.createContext("/health", OrdersApi::health);
        server.start();
        System.out.printf("event=server_listening host=%s port=%d%n", host, port);
    }

    private static void health(HttpExchange exchange) throws IOException {
        try {
            byte[] response = "ok\n".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
        } finally {
            exchange.close();
        }
    }
}
```

```mermaid
flowchart TD
    Launch["Launch OrdersApi"] --> Bind["Bind 127.0.0.1:8080"]
    Bind -->|Success| Register["Register /health handler"]
    Register --> Start["Start HTTP server"]
    Start --> Ready["Print listening event on stdout"]
    Bind -->|BindException| Error["Print bind failure on stderr"]
    Error --> Exit["Exit with status 1"]
```

1. **Launch OrdersApi** means the service starts the JVM and passes `8080` as the port argument.
2. **Bind 127.0.0.1:8080** means asking the operating system to reserve the address and port for this server.
3. On **Success**, **Register /health handler** calls `createContext()`. **Start HTTP server** then calls `start()`. Only after `start()` returns does **Print listening event on stdout** run.
4. On **BindException**, **Print bind failure on stderr** records the address and the exception type. The `<3>` prefix, not the choice of stream, marks that entry as an error.
5. **Exit with status 1** tells `systemd` that the Java process failed. The exit status and the application’s explanation are separate pieces of evidence.

Save the following as `orders-api.service` for a lab machine. `StandardOutput` and `StandardError` name the destination of the two streams. `SyslogIdentifier` gives the stream entries a recognizable label. `SyslogLevel` sets their default priority, and `SyslogLevelPrefix` allows a line to override that default.

```properties
[Unit]
Description=Orders API

[Service]
Type=exec
User=orders
ExecStart=/usr/bin/java --add-modules jdk.httpserver -cp /opt/orders-api/classes com.example.orders.OrdersApi 8080
StandardOutput=journal
StandardError=journal
SyslogIdentifier=orders-api
SyslogLevel=info
SyslogLevelPrefix=yes
```

`Type=exec` lets `systemd` recognize a successful launch of the Java executable. It does not tell `systemd` that Java successfully bound the port. An accepted start request and a working service are different things; the service’s output, exit status, and actual HTTP response tell you more.

On a disposable `systemd` host, use an existing non-root account named `orders` and make sure `/usr/bin/java` points to Java 25. With the Java source at `src/com/example/orders/OrdersApi.java`, compile and install the lab service:

```bash
mkdir -p build/classes
javac --add-modules jdk.httpserver \
  -d build/classes src/com/example/orders/OrdersApi.java

sudo install -d -m 0755 /opt/orders-api/classes
sudo cp -R build/classes/. /opt/orders-api/classes/
sudo install -m 0644 orders-api.service /etc/systemd/system/orders-api.service
sudo systemctl daemon-reload
sudo systemctl start orders-api.service
```

Use the priority prefix here to make the stream protocol visible. In a larger Java application, keep log-level decisions in its logging configuration or adapter rather than adding `<3>` to business code. A plain terminal displays that prefix literally, and another collector may interpret the same line differently.

**Key points**
- A useful event names the failed operation and the resource it was using.
- Standard error and journal error priority are separate choices.
- A successful executable launch does not prove the service bound its port.

## Under the Hood

The collector is `systemd-journald`, a separate process from both the service manager and the JVM. The Java program never opens a journal file. It writes to a *file descriptor*, a numbered handle to an open input or output endpoint. Linux convention assigns descriptor `1` to standard output and descriptor `2` to standard error. The unit determines what those handles point to before Java starts.

```mermaid
sequenceDiagram
    participant M as systemd
    participant J as OrdersApi
    participant D as journald
    participant F as Journal files
    participant C as journalctl
    M->>D: Open journal streams
    M->>J: Launch Java with output handles
    J->>D: Write the error line
    D->>F: Store the journal entry
    C->>F: Read selected entries
    F-->>C: Supply fields and timestamps
```

1. **systemd** sets up the service’s output streams to **journald**. This happens during launch, before the code in `OrdersApi.main` runs.
2. **systemd** launches **OrdersApi** with the output handles already in place. Java does not need a logging dependency or `systemd` client to use them.
3. **OrdersApi** writes the error line. The Linux kernel transports the bytes to **journald** over a local socket.
4. **journald** turns the line into an entry with a message, priority, and metadata, then writes it to **Journal files** if the entry is accepted and storage is available.
5. **journalctl** opens **Journal files** and looks for records in the requested scope. It does not query the Java process or ask **journald** to replay the text.
6. **Journal files** supply the stored fields and timestamps that **journalctl** formats for display. The files are passive; the last arrow represents the data the reader obtains.

### Before Java runs: connect the streams

For `StandardOutput=journal` and `StandardError=journal`, the service launcher connects to journald’s Unix stream socket at `/run/systemd/journal/stdout`. A Unix socket is a communication endpoint on the same machine. A stream socket carries bytes without preserving boundaries between individual writes. The setup also supplies information about the stream, such as its identifier, default priority, and whether to interpret priority prefixes.

The service launcher arranges for the connected output handles to be inherited by the process running Java. In a terminal, the same Java code inherits the terminal’s handles instead. That is why launching the class in your shell is not equivalent to launching it as `orders-api.service`: the source code is the same, but its output destinations are different.

### When Java logs: turn bytes into an entry

Java exposes `System.err` as a `PrintStream`. In this example, the startup thread calls `printf`, which formats the event and ends it with a newline through `%n`. There is no separate application logging thread. The kernel can buffer the bytes on their way to journald; a return from `printf` is not confirmation that a journal record has reached disk.

Journald reads the stream and splits it into records at line boundaries. With prefix parsing enabled, it interprets `<3>` and saves `PRIORITY=3` alongside the remaining text in `MESSAGE`. A Java stack trace printed over several lines generally becomes several entries on this path, not one entry with the entire trace. Likewise, an exceptionally long line can be split at the configured `LineMax=` limit. Neither a Java logging call nor a socket read defines a journal-record boundary.

Journald can attach information from the sender and the operating system, rather than asking the Java service to print it. `_BOOT_ID` identifies the boot and `_SYSTEMD_UNIT`, when present, names the unit associated with the entry. `_PID` is a process identifier; stream records can reflect the process that opened the stream even when a child inherits it and writes to it. Use `_SYSTEMD_INVOCATION_ID`, when present, to distinguish runtime cycles of the same unit within one boot. Do not treat either a PID or a display label as a durable service identity.

The record also carries timestamps. The real-time timestamp is based on the host’s wall clock and is useful for comparing the host with the gateway. The monotonic timestamp measures elapsed time against a clock that does not jump when wall time is corrected; use it only within the same boot. Neither timestamp is the exact instant the application encountered the exception. On this path, bytes have to arrive at the collector first.

### When you query: select records before printing

Native journal files hold entry records that refer to stored field-value data. They maintain indexes for finding field matches. That is different from opening a plain-text file and testing whether every line contains the word `orders`. An exact field match can use the stored field value without relying on the way a terminal line happens to be rendered.

`journalctl` uses the journal reader in `libsystemd`. That reader exposes functions such as `sd_journal_open` to open journals, `sd_journal_add_match` to register a field match, and `sd_journal_next` to advance through entries. With `-b`, the query is scoped by boot ID. With `-u`, it can include several ways records relate to a unit, including manager messages that describe the unit but were not written by the Java process. A direct `_SYSTEMD_UNIT=orders-api.service` match is narrower.

Formatting comes after selection. A compact terminal view can print the time, display label, and message on one line. The verbose view exposes field names and values. Switching views does not change what Java emitted or how the entry was stored.

### See It Yourself

On the disposable host, stop `orders-api.service` and start a foreground copy in one terminal. It holds the same address and port but does not write through the unit’s journal streams.

```bash
sudo systemctl stop orders-api.service
java --add-modules jdk.httpserver -cp build/classes com.example.orders.OrdersApi 8080
```

Leave that copy running. In another terminal, attempt to start the unit and inspect application records from the last few minutes:

```bash
sudo systemctl start orders-api.service

sudo journalctl -b _SYSTEMD_UNIT=orders-api.service \
  --since '5 minutes ago' --output=verbose --no-pager

sudo journalctl -b -u orders-api.service \
  --since '5 minutes ago' -p err --no-pager
```

In the verbose view, look for `PRIORITY=3` and a `MESSAGE` beginning with `event=server_bind_failed`, without `<3>`. `-p err` selects errors and anything more urgent, not just exact priority `3`. To see service-manager information about the exit as well, repeat the `-u` query without `-p err`. When you are done, stop the foreground copy with `Ctrl+C` and start the lab unit again.

**Key points**
- The service launcher connects the output streams before the JVM runs.
- Journald turns stream lines into entries and attaches fields; Java does not write journal files.
- `journalctl` reads the files and filters records independently of the application.

## Keep Logs Useful Under Load

A missing entry can mean several things. The code may not have reached the logging call. The write may not have made it to journald. Journald may have discarded the entry, or an older file may already have been removed. Before treating silence as proof that an event did not happen, check which of those explanations your setup allows.

A *rate limit* is a budget on how many messages are accepted in an interval. *Rotation* closes an active journal file so new records can go into a new file. A file retired by rotation is an *archived* file. Retention controls which archived files remain available to query. Rate limiting can lose the new line you are waiting for; retention can lose a line that definitely existed yesterday.

```mermaid
flowchart TD
    Line["Incoming line"] --> Budget{"Within the rate budget?"}
    Budget -->|No| Drop["Discard the line"]
    Budget -->|Yes| Choice{"Local journal destination?"}
    Choice -->|Persistent| Disk["Persistent journal"]
    Choice -->|Runtime| Run["Runtime journal"]
    Choice -->|Disabled or unavailable| None["No local journal entry"]
    Disk -->|As needed| Rotate["Rotate active files"]
    Run -->|As needed| Rotate
    Rotate -->|If retention calls for it| Trim["Remove eligible archived files"]
```

1. **Incoming line** is a line journald receives from the service. **Within the rate budget?** is the rate-limit decision shown here for a rate-limited service.
2. On **No**, **Discard the line** means its content does not make it into a journal entry. A report of dropped messages can alert you to a gap, but it cannot recover the content.
3. On **Yes**, **Local journal destination?** depends on the storage policy and which locations are usable. Passing the rate check can still result in **No local journal entry**, for example with `Storage=none`.
4. **Persistent journal** means a location under `/var/log/journal`. **Runtime journal** means a location under `/run/log/journal` that does not survive a reboot.
5. In either location, **Rotate active files** closes files to further writes as needed. **Remove eligible archived files** is how journald can reclaim space from closed files. Neither step gives the service a guaranteed number of days of history.

On an ordinary host journal, `Storage=auto` behaves like `Storage=persistent` if `/var/log/journal` exists and like `Storage=volatile` otherwise. `Storage=persistent` requests persistent storage explicitly. In either case where persistent storage is enabled, journald can use runtime storage during early boot or when the persistent location is not writable. Do not learn which policy a host uses only after it reboots during an incident.

For example, an administrator could place the following in `/etc/systemd/journald.conf.d/60-local-budget.conf`. The values illustrate a host policy, not recommended sizes for every host:

```properties
[Journal]
Storage=persistent
SystemMaxUse=1G
RuntimeMaxUse=256M
RateLimitIntervalSec=30s
RateLimitBurst=1000
```

The storage sizes are budgets for journal storage, not reservations for `orders-api.service`. More traffic from other services can shorten the history available for orders. The rate limit applies per service, and the effective burst can be adjusted based on available disk space. Do not use the configured burst as an exact count of records that must be present.

Check what the host can actually show you before you change its settings:

```bash
sudo journalctl --list-boots
sudo journalctl --disk-usage
```

`--list-boots` lists boots represented in the available journal, not every boot the machine has ever had. `--disk-usage` reports the combined disk space used by active and archived journal files. Vacuuming, the explicit removal of old journal files, operates on archived files. It is not an appropriate first response to an incident whose only evidence may be in those files.

High log volume costs the application before journald makes any decision. A Java thread that logs synchronously spends time formatting and writing. If the receiver cannot drain the stream and the socket buffers fill, that thread can block. Even when the collector drops excess entries, the application has already paid to produce the bytes. For a recurring failure, log enough to identify a representative event and count the repeats with a metric, a numeric measurement collected over time. Do not print the same long exception on every failed request while a dependency is down.

Treat local access and exports as data access. An authorization header or customer payload can outlive the request by days and get copied into an incident attachment. It is cheaper and safer to leave it out at the source than to rely on every operator to redact it later.

**Key points**
- Rate limiting can discard new entries; retention can remove records that were successfully stored.
- Persistent storage survives a reboot when available, but it does not guarantee a retention period.
- Limit repetitive logging at the producer, where formatting and blocking costs begin.

## What journalctl Is NOT

The right evidence source depends on where the service sends its output and whether the question crosses a host boundary.

```mermaid
flowchart TD
    Evidence["Choose the evidence"] -->|Output captured by journald| Journal["Local journal"]
    Evidence -->|Application writes a file| File["Application log file"]
    Evidence -->|Request crosses hosts| Fleet["Central logs and traces"]
```

1. **Choose the evidence** starts with the question you want answered and who wrote the record.
2. For **Output captured by journald**, use **Local journal** to see what the collector recorded from the service.
3. If **Application writes a file**, read the **Application log file** or use the collector configured for it. A separate file is not implicitly journal input.
4. If **Request crosses hosts**, use **Central logs and traces** when available. Central logs bring records from multiple hosts together; a trace records how one request moved through its participating services.

### Not a Tail of Every File

If a Java logging configuration opens `/var/log/orders/application.log` itself, those writes go to the file, not to descriptors `1` or `2`. `journalctl -u orders-api.service` can still show that `systemd` started or stopped the service, but it will not discover the file and add its contents. Check the logging destination before concluding the service emitted nothing.

### Not a Parser for Application JSON

The tokens `event=server_bind_failed` and `port=8080` in the example are text inside `MESSAGE`, not separate journal fields. The same applies to a JSON object printed to standard output: on this stream path, the object is still a string inside `MESSAGE`. You can change the journal’s output format without changing that fact:

```bash
sudo journalctl -b _SYSTEMD_UNIT=orders-api.service -n 5 --no-pager -o cat
sudo journalctl -b _SYSTEMD_UNIT=orders-api.service -n 5 --no-pager -o json
```

`-o cat` prints the message without the usual timestamps and labels, useful when you already know the scope. `-o json` represents the journal record as JSON, including its `MESSAGE` field; it does not promote keys found inside that message to journal fields. Use the verbose or JSON view when you need the timestamp and metadata to remain with the evidence.

### Not a Fleet History or an Audit Guarantee

A local journal can explain why this JVM could not bind. It cannot tell you how many gateway requests failed across three machines, and it cannot recover records from a host that no longer exists. Use centralized collection when the investigation needs a history that survives host replacement. If you need an audit record, design its access controls, retention, and delivery separately. A line printed to standard output is not proof that the line was retained.

**Key points**
- `journalctl` can only show records that reached the journals it reads.
- Output format changes what you see, not the underlying record.
- Local logs do not replace fleet-wide request correlation or audit storage.

## Putting It All Together

Return to the `503` at 10:02. The 09:41 listening message establishes that an earlier process started. The 10:02 bind failure establishes where the newer process stopped. It does not establish which process owned the port, whether that process should be there, or whether HTTP traffic can now reach the replacement.

```mermaid
flowchart TD
    Alarm["Gateway reports 503"] --> Window["Read the scoped incident window"]
    Window --> Bind{"Bind failure recorded?"}
    Bind -->|Yes| Check["Check for a current listener"]
    Check --> Restore["Resolve the bind failure and start the intended unit"]
    Restore --> Verify["Verify HTTP and fresh logs"]
    Bind -->|No| Wider["Broaden the evidence"]
```

1. **Gateway reports 503** gives you a symptom and a timestamp. It does not tell you which startup step failed.
2. **Read the scoped incident window** means querying the relevant boot and unit around that timestamp, without a priority filter on the first pass.
3. At **Bind failure recorded?**, take **Yes** if the startup attempt in that window reports the failed bind. **Check for a current listener** determines whether a process is listening on a conflicting address and port now.
4. **Resolve the bind failure and start the intended unit** means working with the owner if you confirm a conflict. If there is no current listener, the conflict may have cleared, or the bind may have failed for another reason. Check the error details before deciding what to do. Do not terminate a listener just because it is unexpected.
5. **Verify HTTP and fresh logs** means looking for a listening event from the new attempt, checking the health endpoint, and confirming that gateway errors stop.
6. On **No**, **Broaden the evidence** means checking for service-manager exit messages, verifying the boot and time bounds, and, if startup succeeded, looking at the gateway or application request path instead.

If the machine rebooted after the incident, `-b` by itself looks in the wrong boot. List the retained boots first. If the incident was in the previous boot and that boot is still present, use `-b -1`:

```bash
sudo journalctl --list-boots

sudo journalctl -b -1 -u orders-api.service \
  --since '2026-11-18 09:58:00 UTC' \
  --until '2026-11-18 10:06:00 UTC' \
  --utc --no-pager
```

If you are on the affected host while the conflict still exists, `ss` can show sockets that are listening for TCP connections. The options below restrict the view to listening TCP sockets, keep port numbers numeric, and ask for process information:

```bash
sudo ss -ltnp 'sport = :8080'  # A snapshot of who holds the port now.
```

A process listening on all local IPv4 addresses can conflict with the attempt to bind just `127.0.0.1`. Check the address as well as the port. In this incident, suppose the listener is a manually launched copy of the Java service. If it is safe to remove it, have its owner stop it in a controlled way, then start the managed unit. If the port is already free when you check, the socket listing does not tell you who held it at 10:02.

Watch the next attempt in one terminal and run the local health check from another after starting the unit:

```bash
sudo journalctl -b -u orders-api.service -n 20 -f
```

```bash
curl --fail --silent --show-error http://127.0.0.1:8080/health
```

The `-f` option follows new matching entries after printing the recent ones; `Ctrl+C` stops the viewer, not the service. A response of `ok` is useful but could come from the wrong listener. Pair it with a fresh `event=server_listening` from the intended start and, if ownership is still in doubt, another socket check. Then verify the path that mattered to users: the gateway is no longer returning `503` for orders requests.

**Key points**
- A bind error shows where startup stopped; a socket listing shows who holds the port now.
- After a reboot, choose the retained boot that contains the incident.
- Confirm recovery with fresh records, the expected listener, and a working request path.
