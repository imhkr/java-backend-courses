# DNS Resolution

The `checkout` service needs to call `https://inventory.example.com/v1/stock/SKU-42`. The URL is correct, and the code worked yesterday. Now a replacement checkout instance fails with `UnknownHostException`. The inventory service sees no request, so there is no HTTP status code to investigate.

The team had moved inventory to a new address that morning. Older checkout instances were still sending traffic over connections they had already opened. A new instance had no connection to reuse and could not turn `inventory.example.com` into an address it could connect to.

The team had checked that the new address answered from a laptop. That established that the server was reachable from one place. It did not establish that the application could look up the name from where it actually ran. When the team checked from the failing environment, it found that the name had been removed from the internal DNS zone, the portion of the DNS namespace the team managed.

After restoring the record, the team checked the answer from the checkout environment and tested a new connection. It kept the old inventory endpoint alive during the transition. The incident now had three separate questions: Can we look up the name? Can we connect to an address it returns? Can we get the expected HTTP response?

**DNS resolution is the process of looking up information for a name in the Domain Name System, such as the IP addresses a client can use to connect to a server.**

## From a URL to an Address

The **host** in the checkout URL is `inventory.example.com`. The **scheme**, `https`, tells the client which protocol to use and gives it a default port of `443`. The **path**, `/v1/stock/SKU-42`, tells the server which resource the client wants. For this address lookup, only the host matters. Neither the path nor the port is part of an address query.

An **IP address** identifies a destination at the network layer. An `A` record holds an IPv4 address, such as `192.0.2.40`; an `AAAA` record holds an IPv6 address, such as `2001:db8::40`. Those addresses are reserved for documentation, as is `example.com`. Treat them as placeholders throughout the lesson.

A **resolver** is the component that obtains an answer for a name. An answer can contain more than one address. That gives a client candidates to connect to; it does not tell the client which candidate is healthy. A client that supports both IPv4 and IPv6 may consider addresses from both record types.

```mermaid
flowchart LR
    URL["Checkout URL"] --> Host["Host name"]
    Host --> Lookup["Address lookup"]
    Lookup --> Addresses["Candidate IP addresses"]
    Addresses --> Connect["New connection"]
    URL --> Path["HTTP path"]
    Path --> Request["HTTP request"]
    Connect --> Request
```
1. **Checkout URL** contributes a **Host name** for finding the destination and an **HTTP path** for identifying the requested resource.
2. **Host name** goes to **Address lookup**; the lookup does not need the **HTTP path**.
3. **Address lookup** provides **Candidate IP addresses** when it succeeds. There may be one address or several.
4. **Candidate IP addresses** give the client destinations to try for a **New connection**. This path assumes the client does not already have a usable connection.
5. The **New connection** carries the **HTTP request** once the connection and HTTPS setup succeed. The **HTTP path** is used in that request, not in DNS.

You may see a `CNAME` record instead of an address record at the name you queried. A `CNAME` names another DNS name. For example, `inventory.example.com` might point to `inventory-edge.example.net`. To get an address, the resolver follows the alias and obtains `A` or `AAAA` information for the target. The alias and the target address are separate records and can be cached for different lengths of time.

The distinction matters when you debug a cutover. Seeing the expected alias proves that one part of the DNS setup is correct. The target can still fail to resolve, return an old address, or return an address your application cannot reach. Check the address results that the application needs, not just the first record you recognize.

**Key points**
- An address lookup uses the host name, not the URL path or port.
- `A` records hold IPv4 addresses; `AAAA` records hold IPv6 addresses.
- A `CNAME` points to another name, not directly to an IP address.

## Inspect the Lookup from Java

Start with a diagnostic program that does one thing: ask Java what addresses it can obtain for a host. `InetAddress` is the JDK type that represents an IP address. Its static `getAllByName` method accepts a host name and returns an array of `InetAddress` values, or throws `UnknownHostException` when it cannot determine an address. Pass the host, not the full URL.

Save this as `src/com/example/dns/ResolveInventory.java`:

```java
package com.example.dns;

import java.net.InetAddress;
import java.net.UnknownHostException;

public final class ResolveInventory {
    private ResolveInventory() {
    }

    public static void main(String[] arguments) throws UnknownHostException {
        if (arguments.length != 1 || arguments[0].isBlank()) {
            throw new IllegalArgumentException("Usage: ResolveInventory <host>");
        }

        String host = arguments[0];
        InetAddress[] addresses = InetAddress.getAllByName(host); // Resolve here.

        for (InetAddress address : addresses) {
            System.out.println(address.getHostAddress()); // Print the numeric address.
        }
    }
}
```

Compile it with Java 25. Run it with `localhost` as a local check, then substitute your inventory host and run it from the checkout environment. Do not expect `localhost` to demonstrate a DNS exchange: the operating system may resolve it locally without sending a query.

```bash
javac --release 25 -d out src/com/example/dns/ResolveInventory.java
java -cp out com.example.dns.ResolveInventory localhost
```

`getHostAddress()` prints the numeric address. That is useful here because the question is what destination Java obtained, not what name might be associated with that address. An address printed by the program is not proof that a connection, HTTPS setup, or HTTP request will succeed.

```mermaid
flowchart TD
    Probe["Java probe"] --> Lookup["InetAddress lookup"]
    Lookup -->|Addresses found| Print["Print numeric addresses"]
    Lookup -->|No address obtained| Failure["UnknownHostException"]
```
1. **Java probe** takes a host name and passes it to **InetAddress lookup**, which uses the lookup path available to that JVM.
2. On **Addresses found**, **InetAddress lookup** returns address objects. **Print numeric addresses** shows the actual candidates rather than just repeating the input name.
3. On **No address obtained**, **InetAddress lookup** throws **UnknownHostException**. The probe does not try a connection or produce an HTTP result.

Use the lookup explicitly in a diagnostic, not as a required step before every application request. A normal HTTP client already knows how to work with a host name. A preliminary lookup adds another operation, and a successful result does not guarantee that the client will use the same address on its next connection.

**Key points**
- Use `InetAddress.getAllByName` to see the candidates visible to a JVM.
- Run the diagnostic in the application environment; a laptop can see different results.
- A successful lookup does not prove that the destination accepts connections.

## Under the Hood

Follow `InetAddress.getAllByName("inventory.example.com")` on a fresh JVM with the default JDK resolver. A **cache** is stored information that can be reused instead of fetching it again. In the trace below, assume there is no usable cached answer for the name, no local hosts-file answer, and no cached guidance at the network resolver about where to ask. Assume a conventional DNS setup, where the operating system can send a query to a configured resolver over the network.

A **recursive resolver** accepts a request for a final answer and does the work of finding it. An **authoritative name server** answers from DNS data it serves for a zone. A **delegation** says which servers to ask next for part of the namespace. The root servers can refer the resolver to servers for a **top-level domain**, such as `.com`; those servers can refer it to the authoritative servers for `example.com`. The diagram groups those different servers under **Hierarchy** to keep the call order readable.

```mermaid
sequenceDiagram
    participant App as Checkout thread
    participant JDK as InetAddress
    participant OS as OS lookup
    participant Rec as Recursive resolver
    participant DNS as Hierarchy
    App->>JDK: Resolve inventory name
    JDK->>JDK: Check JVM cache
    JDK->>OS: Look up host addresses
    OS->>Rec: Request address answer
    Rec->>DNS: Ask root about com
    DNS-->>Rec: Refer to com servers
    Rec->>DNS: Ask com about example.com
    DNS-->>Rec: Refer to zone servers
    Rec->>DNS: Ask zone for address
    DNS-->>Rec: Return record and TTL
    Rec-->>OS: Return DNS answer
    OS-->>JDK: Return address data
    JDK->>JDK: Cache result by policy
    JDK-->>App: Return address array
```
1. **Checkout thread** asks **InetAddress** to resolve the inventory name. The method is synchronous: the calling thread does not continue past the call until it returns or throws.
2. **InetAddress** checks the JVM cache for this host name. This example is a miss, so **InetAddress** asks **OS lookup** for host addresses through the built-in resolver.
3. **OS lookup** has no usable local answer in this example. It asks **Recursive resolver** for an address answer. The operating system is not itself walking the DNS hierarchy in this trace.
4. **Recursive resolver** asks a root server in **Hierarchy** where to continue. The root server refers it to `.com` servers instead of supplying inventory’s address.
5. **Recursive resolver** asks a `.com` server in **Hierarchy** about `example.com`. The `.com` server refers it to the zone’s authoritative servers.
6. **Recursive resolver** asks an authoritative server in **Hierarchy** for the address record. The server returns the record and its **time to live**, or **TTL**: how long the record may ordinarily be cached, in seconds.
7. **Recursive resolver** can keep the answer in its own cache and return the DNS answer to **OS lookup**. **OS lookup** returns address data to **InetAddress**.
8. **InetAddress** caches the result according to the JVM’s policy and returns an array to **Checkout thread**. The next caller may get an answer at the cache check without reaching **OS lookup**.

The JDK boundary is the `java.net.spi.InetAddressResolver` interface. The built-in resolver uses the platform's name lookup facilities. Java also exposes `java.net.spi.InetAddressResolverProvider` for supplying a different resolver. That is an extension point, not a step you need to configure for ordinary applications. With the built-in path, the platform's lookup rules decide whether to consult a hosts file, a local resolver service, DNS, or another configured source.

At startup, the application has URLs in configuration, and the platform has name lookup rules. Neither fact means the inventory name has been resolved. A library might resolve it during startup if it makes an early connection, but storing a URL in a configuration object does not do that. The explicit Java call in this lesson triggers the lookup at run time.

At run time, the JVM cache is a process-local mapping from host names to lookup results. A successful result has address data; a failed result can also be cached. Caching failures avoids repeatedly paying for a failed lookup, but it can make a fixed name appear broken for a while. The recursive resolver has a separate cache of DNS data, shared by clients that use it. It can reuse address records and referrals, so a cache miss in Java does not imply a trip to the root.

These caches do not use one shared clock. A recursive resolver can cache a DNS record using its record TTL. Java's `networkaddress.cache.ttl` and `networkaddress.cache.negative.ttl` are security properties that control caching of successful and failed name lookups in the JVM. Do not assume the record TTL returned by DNS becomes the JVM's cache lifetime. With the built-in resolver, the JVM gets addresses from the platform, not a DNS response that it can use as a per-record expiration schedule.

The sequence shows one record lookup. An address lookup may need `A` and `AAAA` queries, and an alias can lead to additional queries. DNS commonly carries standalone queries over UDP, which does not require a connection setup. If a response indicates it was truncated, a DNS client can repeat the query over TCP. None of these DNS exchanges is the HTTPS connection that checkout eventually needs.

### See It Yourself

If `dig` is installed, run these queries from the same environment as checkout, with your real host in place of the example. `dig` is a DNS query tool. It lets you inspect the DNS answer separately from the platform's general-purpose name lookup.

```bash
host=inventory.example.com
dig "$host" A +noall +comments +answer +authority
dig "$host" AAAA +noall +comments +answer +authority
java -cp out com.example.dns.ResolveInventory "$host"
```

Read each `dig` result for its response status, record type, address or alias, and TTL. Repeat the DNS query against the same resolver. A lower TTL on a repeated answer can be evidence that the resolver served a cached record. A fresh invocation of `java`, by contrast, starts a new JVM and cannot show reuse of the previous JVM's cache.

To observe reuse in one process, issue the lookup twice in a JShell session. For a host you control that resolves successfully, the two calls give you two opportunities to watch the lookup path. If you have access to query logs for the recursive resolver, compare those logs with the timestamps of your calls. No second DNS query is consistent with caching, but a resolver log alone cannot tell you whether Java or an operating-system cache supplied the second answer.

```bash
jshell <<'EOF'
java.net.InetAddress.getAllByName("inventory.example.com");
java.net.InetAddress.getAllByName("inventory.example.com");
/exit
EOF
```

**Key points**
- A Java cache miss goes to the platform resolver when you use the built-in JDK resolver.
- A recursive resolver follows referrals only as far as its cached information requires.
- DNS record TTLs and JVM lookup cache lifetimes are separate policies.
- `dig` shows DNS replies; `InetAddress` shows what the JVM obtained through its lookup path.

## Failure Modes in Production

First, separate the DNS response from the Java symptom. `NXDOMAIN` reports a nonexistent name in that DNS view: the queried name itself, or the final target if the response contains a `CNAME` chain. `NOERROR` with no answer for the requested type can mean the name exists but has no record of that type. For example, an IPv4-only name can return an `A` answer and no `AAAA` answer. `SERVFAIL` means the server could not complete the query; it does not say the name is absent. A timeout is different again: no reply arrived before the client stopped waiting. `UnknownHostException` does not, by itself, distinguish those cases.

Second, separate an old address from a missing address. During a move, some processes may obtain the new address while others still use the old one. A third group may reuse existing connections and do no address lookup at all. Turning off the old endpoint as soon as one fresh probe sees the new answer can break customers whose clients have not moved.

```mermaid
flowchart TD
    Change["Address change"] --> DNS["DNS cache"]
    Change --> JVM["JVM cache"]
    Change --> Pool["Open connections"]
    DNS --> Old["Old endpoint traffic"]
    JVM --> Old
    Pool --> Old
```
1. **Address change** updates the published address. A **DNS cache** can still hold the earlier record until it expires, providing the old address for new connections and generating **Old endpoint traffic**.
2. **Address change** does not invalidate the **JVM cache**. A process can still receive the old address from Java and start a new connection that adds to **Old endpoint traffic**.
3. **Address change** does not close **Open connections**. A client can send another request over one of those connections and add to **Old endpoint traffic** without doing any lookup.

A **connection pool** keeps established connections available for reuse. Its lifetime is a separate concern from the lifetime of an address in a cache. Plan a move around both. If appropriate, lower the record TTL in advance and allow the old TTL to pass before changing the address. Keep the old endpoint serving while clients shift, and watch traffic on both endpoints. A low TTL cannot force a client to close a live connection or discard a JVM cache entry.

A slow lookup can also turn a resolver incident into an application incident. Imagine many checkout requests arriving just as clients need fresh connections. A synchronous lookup holds the calling thread until it completes. Even if the server can handle the HTTP traffic, work can pile up waiting for resolution. Immediate retries make the problem worse if they increase pressure on an already slow resolver. Use bounded request budgets and retry policies appropriate to the caller, and check the resolver itself before increasing retry counts. Disabling caching across the fleet is not a safe default: it shifts more work to the resolver precisely when the fleet needs it most.

The tempting workaround during a cutover is to paste the new IP address into the HTTPS URL. That changes more than the lookup. HTTPS uses TLS to protect the connection and authenticate the server's identity; the client verifies the certificate against the host in the URL. An IP literal is not the DNS name that a certificate for `inventory.example.com` identifies.

```java
package com.example.dns;

import java.net.URI;
import java.net.http.HttpRequest;
import java.time.Duration;

public final class PinnedInventoryRequest {
    private PinnedInventoryRequest() {
    }

    public static HttpRequest stockRequest() {
        return HttpRequest.newBuilder()
                .uri(URI.create("https://192.0.2.40/v1/stock/SKU-42")) // Wrong: changes the HTTPS host.
                .timeout(Duration.ofSeconds(3))
                .GET()
                .build();
    }
}
```

Keep the service name in the URL. This version builds a request without performing DNS at construction time. When you send the request, a client connecting directly can resolve the host if it needs a new connection. The request timeout expresses a client-side deadline; it is not a DNS cache setting or a standalone DNS query timeout.

```java
package com.example.dns;

import java.net.URI;
import java.net.http.HttpRequest;
import java.time.Duration;

public final class NamedInventoryRequest {
    private NamedInventoryRequest() {
    }

    public static HttpRequest stockRequest() {
        return HttpRequest.newBuilder()
                .uri(URI.create("https://inventory.example.com/v1/stock/SKU-42")) // Right: keeps the service identity.
                .timeout(Duration.ofSeconds(3))
                .GET()
                .build();
    }
}
```

For a one-off comparison, tell `curl` which address to try while keeping the intended name in the URL. Run the normal request and the address override from the same environment. `--noproxy '*'` makes these direct tests; do not use it as a substitute for testing a required production proxy path.

```bash
curl --noproxy '*' --connect-timeout 3 --max-time 5 \
  https://inventory.example.com/v1/stock/SKU-42

curl --noproxy '*' --connect-timeout 3 --max-time 5 \
  --resolve inventory.example.com:443:192.0.2.40 \
  https://inventory.example.com/v1/stock/SKU-42
```

If the named request fails to resolve and the override succeeds, the chosen address can serve that name on the tested path. You have isolated the lookup as a useful next place to investigate without disabling certificate checks. You have not proved that the checkout JVM uses the same resolver path as `curl`, or that every published address works.

**Key points**
- `UnknownHostException` is a symptom; inspect DNS replies to distinguish absence from lookup failure.
- DNS caches, JVM caches, and open connections can outlive an address change independently.
- Keep the host name in HTTPS URLs, even when testing one specific address.
- Under load, slow lookups and eager retries can consume application capacity.

## What DNS Resolution Is NOT

A successful lookup answers a narrow question. In a direct HTTPS call on a new connection, the client still has to reach the address, authenticate the server, and exchange HTTP messages. The diagram shows a TCP-based call, as used by HTTPS with HTTP/1.1 or HTTP/2; HTTP/3 uses QUIC instead. Treat the first failed step as a clue about which evidence to collect.

```mermaid
flowchart LR
    DNS["DNS lookup"] -->|Address obtained| TCP["TCP connection"]
    TCP -->|Connection opens| TLS["TLS setup"]
    TLS -->|TLS established and identity verified| HTTP["HTTP exchange"]
```
1. **DNS lookup** produces **Address obtained**, a candidate destination. It has not opened a connection or asked the inventory application for anything.
2. **TCP connection** is the client's attempt to open a reliable byte stream to the candidate address and port. **Connection opens** means that attempt succeeded, not that the server can prove its HTTPS identity.
3. **TLS setup** establishes the protected connection. **TLS established and identity verified** means the client completed setup and accepted the server's identity for the requested host.
4. **HTTP exchange** sends the request and receives a response when the server can handle it. An HTTP response can still report an error.

### Not a Health Check

A DNS answer can list an address for an endpoint that is offline, is not listening on port `443`, or is too busy to finish a request. DNS does not probe each candidate as part of every client lookup. If you see two addresses, test both before deciding that the service is healthy or that DNS is to blame. One working candidate can hide a partial failure in tests that always pick it.

### Not an HTTP Redirect

A `CNAME` changes where the resolver looks for address records. It does not change the URL the caller requested. An HTTP redirect is a response from a server that supplies a new target, commonly in a `Location` header. DNS alias resolution happens before that server could send such a response. If you need clients to move from `/v1/stock` to `/v2/stock`, an alias cannot do the job.

### Not a Global Cutover Switch

The same name can intentionally return different addresses in different networks. An internal resolver might answer with a private address while a public resolver has no record at all. Even clients that consult the same resolver can hold results from different times. A successful query from one laptop is evidence about that laptop's DNS view at that moment, not proof that every checkout instance has switched.

**Key points**
- An address record gives a destination, not proof of endpoint health.
- A DNS alias does not rewrite a URL or issue an HTTP redirect.
- Verify DNS from the network and process that need the answer.

## Putting It All Together

Return to checkout. The new instance failed before inventory received an HTTP request. The useful next test was not another request from a laptop or a search for server-side HTTP errors. It was a lookup for the exact host in the failing environment, followed by a test of the destination without changing the HTTPS identity.

```mermaid
flowchart TD
    Start["Checkout failure"] --> Java["JVM lookup"]
    Java -->|Fails| DNS["Inspect DNS reply"]
    Java -->|Returns addresses| Test["Test named endpoint"]
    DNS -->|Lookup repaired| Java
    Test -->|Test fails| Layers["Identify failed layer"]
    Test -->|Test succeeds| Move["Verify cutover"]
```
1. **Checkout failure** gives you the process and host to investigate. Start with **JVM lookup** in that environment rather than assuming a workstation sees the same records.
2. If **JVM lookup** **Fails**, **Inspect DNS reply** for the address record types the service uses. Check whether the name is absent, the record type is missing, or resolution itself fails. If a DNS query succeeds while Java fails, compare the platform lookup path and consider cached failure.
3. After **Lookup repaired**, return to **JVM lookup**. Check a fresh process as well as the long-running service if possible; a fresh result does not prove the running process has discarded a cached failure.
4. If **JVM lookup** **Returns addresses**, **Test named endpoint**. When testing a single candidate, retain the original host name so the test still checks the intended HTTPS identity.
5. If the **Test fails**, **Identify failed layer**: lookup if the test resolves the name again, then connection setup, TLS, or HTTP. A direct address override lets you test the later steps without another lookup for the service name.
6. If the **Test succeeds**, **Verify cutover** by checking fresh connections from the application and measuring whether traffic to the old endpoint has subsided. A successful probe is a starting point, not a reason to shut the old endpoint off immediately.

In the checkout incident, restoring the internal record fixed the authoritative data. Checking from the failing environment proved that a new process could obtain the address. Watching old and new endpoint traffic then answered a different question: whether existing clients had actually moved. Those checks were useful because each tested one boundary instead of treating “the API is down” as a diagnosis.

**Key points**
- Start with the exact host name, the failing environment, and a fresh connection.
- Check resolution, connection setup, TLS, and HTTP as separate steps.
- Keep the old endpoint serving until observed traffic supports retiring it.
