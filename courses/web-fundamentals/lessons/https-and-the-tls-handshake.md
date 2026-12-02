# HTTPS and the TLS Handshake

Your Java checkout service calls `http://localhost:8080/quote?postalCode=10001` and gets `{"currency":"USD","amount":"12.50"}`. You move the quote service to another host. Now the request carries a customer’s postal code across a network you don’t control. How does checkout know it reached the quote service, and who can read or change the request on the way?

You switch to `https://quotes.example.com/quote?postalCode=10001`. The quote service presents a certificate, a signed document that binds a public key to an identity such as a DNS name. Checkout verifies the certificate and checks that the server controls the matching private key. Only then does it send the postal code.

The upgrade works until a certificate rotation. The replacement certificate is valid and came from the right issuer, but the server sends only its own certificate. A new checkout instance cannot connect the certificate to an issuer it trusts. The quote service is healthy, but the request never reaches its controller.

You fix what the server sends and verify the connection from checkout’s network. The same controller returns the same quote. The difference is that checkout has authenticated a peer authorized for `quotes.example.com`. TLS keeps passive network observers from reading the HTTP content and lets the receiver detect tampering with it in transit.

**HTTPS is HTTP secured using Transport Layer Security (TLS). The TLS handshake authenticates the server and establishes traffic keys.** In this lesson’s HTTP/1.1 over TCP example, TLS records carry the HTTP data. HTTP/3 instead uses QUIC to carry and protect HTTP data, with TLS providing authentication and key establishment.

## What Checkout Needs to Verify

An HTTP request describes what you want the server to do. TLS answers a different question: can you safely send that request to the peer on this connection? For the HTTP/1.1 over TCP example in this lesson, checkout first opens a TCP connection, a reliable stream of bytes between two sockets. It then negotiates TLS on that stream. A successful TCP connection proves that something accepted the connection, not that the peer is `quotes.example.com`.

Checkout uses two separate checks to decide whether it can trust the server’s identity. A *certificate chain* links the server certificate, also called the *leaf*, through any necessary intermediates to a *trust anchor*. A trust anchor is trusted identity and public-key information, commonly supplied as a root certificate from a certificate authority (CA). A client can also trust the leaf directly, as in this lab. A *trust store* is where the client gets those trust anchors. The server usually sends its leaf and any required intermediate certificates, not the root. Receiving a root from a server does not make it trusted.

The chain answers, “Was this key certified by an issuer I trust, under rules I accept?” The *hostname check* answers, “Was this key certified for the name I requested?” The name comes from the URL. For a DNS name, the client looks for a matching DNS entry in the certificate’s *Subject Alternative Name* extension, or SAN. A certificate for `billing.example.com` does not authorize a connection to `quotes.example.com`, even if the same CA issued both. If the URL uses an IP address, the certificate needs a matching IP SAN.

The server also has to prove it holds the private key. Certificates are public; anyone can copy one. In a full TLS 1.3 handshake, the server signs a summary of the handshake messages with its private key. The client checks the signature with the public key in the leaf. This ties the identity in the certificate to this specific connection.

```mermaid
flowchart TD
    U["URL host: quotes.example.com"] --> C["Connect over TCP"]
    C --> T["Check chain, name and key proof"]
    T -->|"Checks pass"| H["Send HTTP over TLS"]
    T -->|"A check fails"| F["Stop before HTTP"]
```
1. **URL host: quotes.example.com** is the reference name checkout verifies, even if that name resolves to several IP addresses.
2. **Connect over TCP** gives checkout a byte stream. It does not identify the application on the other side.
3. **Check chain, name and key proof** establishes that the connection is to a peer authorized for that name, not just to a server that can present a certificate.
4. **Checks pass** leads to **Send HTTP over TLS** after the handshake completes. The TLS implementation protects the request and response with the negotiated keys.
5. **A check fails** leads to **Stop before HTTP**. Checkout reports a connection failure rather than sending the postal code.

Authentication is about identity. *Encryption* hides content; *integrity* makes unauthorized changes detectable. A connection can be encrypted to the wrong peer if you skip authentication. That is why “the connection uses encryption” is not enough. Ordinary HTTPS authenticates the server through TLS; a session cookie or token can separately authenticate the caller at the HTTP layer. *Mutual TLS*, or mTLS, additionally authenticates the client with a certificate, but adds certificate issuance and rotation work for every participating client.

**Key points**
- TCP delivers bytes; TLS authenticates the peer and protects those bytes.
- A trusted certificate chain and a matching hostname answer different questions.
- A certificate is public; a signature proves possession of the private key.

## Serve and Call a Quote Endpoint

Build the quote service with `spring-boot-starter-webmvc`. The controller does not open a socket or load a certificate. It defines what happens after an HTTP request gets through to the application. Keep the response fixed for this exercise so you can tell a transport failure apart from a change in business logic.

```java
package com.example.quotes;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class QuoteApplication {

    public static void main(String[] args) {
        SpringApplication.run(QuoteApplication.class, args);
    }

    @GetMapping("/quote")
    public Quote quote(@RequestParam("postalCode") String postalCode) {
        return new Quote("USD", "12.50");
    }

    public record Quote(String currency, String amount) {
    }
}
```

For local work, use a self-signed certificate, meaning a certificate signed with its own private key rather than by a separate issuer. Generate a *keystore*, a file that in this example holds the server’s private key and certificate. PKCS#12 is the keystore format used here. Then export only the public certificate so the client can trust this specific local server.

```bash
export TLS_STORE_PASSWORD='local-lesson-only'

keytool -genkeypair \
  -alias quotes-local -keyalg RSA -keysize 3072 \
  -dname 'CN=localhost' -ext 'SAN=dns:localhost' \
  -validity 30 -storetype PKCS12 \
  -keystore quotes-local.p12 -storepass:env TLS_STORE_PASSWORD

keytool -exportcert -rfc \
  -alias quotes-local -keystore quotes-local.p12 \
  -storepass:env TLS_STORE_PASSWORD -file quotes-local.pem
```

Use the DNS name `localhost`, not `127.0.0.1`: the command only adds a DNS SAN for `localhost`. Run the service from the directory containing `quotes-local.p12`, or use an absolute file location. Keep the keystore out of version control. The sample password is for this exercise only.

In `application.yml`, configure the embedded server to use the private key. The `enabled-protocols` setting restricts this exercise to TLS 1.3 so the wire exchange matches the walkthrough. In production, choose a protocol policy with the clients you actually support in mind.

```yaml
server:
  port: 8443
  ssl:
    enabled: true
    key-store: "file:./quotes-local.p12"
    key-store-type: "PKCS12"
    key-store-password: "${TLS_STORE_PASSWORD}"
    key-alias: "quotes-local"
    enabled-protocols:
      - "TLSv1.3"
```

```mermaid
flowchart LR
    K["quotes-local.p12"] --> S["Tomcat on port 8443"]
    K -->|"Export certificate"| P["quotes-local.pem"]
    P -->|"Import certificate"| T["Checkout trust store"]
    T -->|"Provides trust anchor"| C["Checkout HTTPS client"]
    C -->|"Verify certificate and localhost"| S
    S --> Q["Quote controller"]
```
1. **quotes-local.p12** holds the key and certificate that **Tomcat on port 8443** loads when it configures the secure listener.
2. **Export certificate** produces **quotes-local.pem** from the same keystore, without copying the private key.
3. Checkout imports the certificate from **quotes-local.pem** into the **Checkout trust store** as an explicit local trust anchor.
4. The **Checkout HTTPS client** uses that anchor for certificate validation and separately verifies the name `localhost` when connecting to **Tomcat on port 8443**.
5. **Tomcat on port 8443** forwards a decoded HTTP request to the **Quote controller** only after the secure connection is established and the client sends the request.

Start by checking with `curl`. The `--cacert` flag supplies a certificate to trust without disabling name checks. Quoting the URL keeps the shell from interpreting its punctuation.

```bash
curl --http1.1 --cacert quotes-local.pem \
  'https://localhost:8443/quote?postalCode=10001'
```

For a Java checkout client, the Java Secure Socket Extension (JSSE) supplies the JDK’s TLS implementation. An `SSLContext` supplies TLS configuration to the client. A separately initialized `TrustManagerFactory` builds trust managers from the anchors in a `KeyStore`. The client supplies those managers to `SSLContext.init(...)`. The exercise uses an in-memory `KeyStore` containing only the exported certificate, so trusting this local server does not change the entire JVM’s trust policy.

Use a JDK `HttpClient` as the transport for Spring’s synchronous `RestClient`. Construct both once and reuse them; creating a new transport for every request prevents connections from being reused by subsequent requests. With `spring-boot-starter-restclient` on checkout’s classpath, this class is a runnable example. In an application, supply the configured `RestClient` through constructor injection as shown here.

```java
package com.example.checkout;

import java.io.IOException;
import java.io.InputStream;
import java.net.http.HttpClient;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.time.Duration;

import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;

import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

public final class QuoteClient {

    private final RestClient restClient;

    public QuoteClient(RestClient restClient) {
        this.restClient = restClient;
    }

    public String quote(String postalCode) {
        return restClient.get()
                .uri("/quote?postalCode={postalCode}", postalCode)
                .retrieve()
                .body(String.class);
    }

    public static void main(String[] args)
            throws IOException, GeneralSecurityException {
        RestClient restClient = localRestClient(Path.of("quotes-local.pem"));
        System.out.println(new QuoteClient(restClient).quote("10001"));
    }

    public static RestClient localRestClient(Path certificatePath)
            throws IOException, GeneralSecurityException {
        CertificateFactory certificateFactory = CertificateFactory.getInstance("X.509");
        Certificate certificate;
        try (InputStream input = Files.newInputStream(certificatePath)) {
            certificate = certificateFactory.generateCertificate(input);
        }

        KeyStore trustStore = KeyStore.getInstance("PKCS12");
        trustStore.load(null, null);
        trustStore.setCertificateEntry("quotes-local", certificate);

        TrustManagerFactory trustManagers =
                TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        trustManagers.init(trustStore);

        SSLContext sslContext = SSLContext.getInstance("TLS");
        sslContext.init(null, trustManagers.getTrustManagers(), null);

        HttpClient transport = HttpClient.newBuilder()
                .sslContext(sslContext)
                .connectTimeout(Duration.ofSeconds(3))
                .version(HttpClient.Version.HTTP_1_1)
                .build();

        JdkClientHttpRequestFactory requestFactory =
                new JdkClientHttpRequestFactory(transport);
        requestFactory.setReadTimeout(Duration.ofSeconds(5));

        return RestClient.builder()
                .baseUrl("https://localhost:8443")
                .requestFactory(requestFactory)
                .build();
    }
}
```

The `javax.net.ssl` imports are Java SE APIs in Java 25, not legacy Jakarta EE imports. The custom trust store is deliberately narrow: use it for this local endpoint, not as a general client for public APIs. For a publicly issued production certificate, leave the `HttpClient` on its default TLS context unless you have a reason to configure a different trust policy. For an internal CA, add the intended organizational trust anchor under a managed policy rather than distributing rotating leaf certificates to every caller.

**Key points**
- Keep the private key on the server and give clients only public trust material.
- Put the actual connection name in the certificate’s SAN.
- Reuse the HTTP client, and scope custom trust to the destinations that need it.

## Under the Hood

Start at `new SpringApplication` only if you are constructing Boot’s launcher yourself; here the startup line is `SpringApplication.run(...)`. During context refresh, Boot’s `ServletWebServerApplicationContext` creates embedded Tomcat in `onRefresh()`. Boot removes its connectors during that early initialization. The listener becomes available when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after the singletons have been built. This distinction matters when you debug startup: a created server object is not yet a listening HTTPS socket.

For this configuration, Tomcat’s *connector*, the component that accepts connections and implements the server-side transport, uses its Java NIO endpoint, `NioEndpoint`. NIO is Java’s nonblocking I/O API. With the JSSE TLS implementation, Tomcat uses `SSLContext` to create an `SSLEngine` per secure connection. `SSLEngine` holds handshake and record state but does not own a socket. Tomcat supplies network bytes in buffers. The engine processes handshake messages internally and writes decrypted application bytes to destination buffers when available. Keeping socket I/O separate from TLS lets the server wait on many connections without giving each idle connection its own thread.

On checkout, the `RestClient` call delegates transport work to `JdkClientHttpRequestFactory`, which uses the JDK `HttpClient`. The HTTP client owns its connections and uses a selector, a facility for waiting on multiple sockets, to drive I/O. The application thread still sees a synchronous call and waits for the result. On a cold connection, the first HTTP request waits for TCP and TLS. On a reusable HTTPS connection, both have already happened.

A *TLS record* is a framed unit of bytes on the wire. Some initial records contain cleartext handshake messages; once the handshake keys are available, the peers protect subsequent handshake records. A *transcript* is the ordered set of handshake messages so far, tracked as a running hash for key derivation and authentication. The diagram follows a normal full TLS 1.3 handshake with no client certificate, no extra round trip to request a different key share, and no prior session to resume.

```mermaid
sequenceDiagram
    participant C as Checkout
    participant T as Tomcat TLS
    participant H as Tomcat HTTP and Spring MVC
    participant Q as Quote controller
    C->>T: ClientHello
    T-->>C: ServerHello
    T-->>C: EncryptedExtensions
    T-->>C: Certificate
    T-->>C: CertificateVerify and Finished
    Note over C: Validate chain, hostname, key proof and Finished
    C->>T: Finished
    C->>T: Encrypted HTTP request
    T->>H: Decrypted HTTP request bytes
    H->>Q: Invoke controller with postalCode
    Q-->>H: Quote value
    H-->>T: Serialized HTTP response bytes
    T-->>C: Encrypted HTTP response
```
1. **Checkout** sends `ClientHello`. It offers TLS versions, cipher suites, and a *key share*, a public value for agreeing on a shared secret. For a DNS host it normally includes *Server Name Indication* (SNI), the requested name. **Tomcat TLS** can use SNI to select a certificate when several names share one listener. SNI does not itself verify a name. The client can also offer application protocols through *Application-Layer Protocol Negotiation* (ALPN).
2. **Tomcat TLS** sends `ServerHello` with its selections and its key share. Both peers combine their own temporary private value with the other peer’s public share to compute the same shared secret. TLS 1.3 feeds this secret and the handshake transcript into a key derivation function to obtain separate handshake keys for each direction. The shared secret is not sent across the network.
3. **Tomcat TLS** sends `EncryptedExtensions` under the handshake keys. This message carries negotiated options that do not belong in `ServerHello`, such as the selected application protocol if ALPN was negotiated. The lesson forces HTTP/1.1 rather than relying on a particular ALPN result.
4. **Tomcat TLS** sends `Certificate`: the leaf and any intermediates the server is configured to send. In this local exercise the leaf is self-signed and is already trusted directly by **Checkout**.
5. **Tomcat TLS** sends `CertificateVerify`, a signature over data derived from the transcript, and `Finished`, a keyed check over the transcript. The certificate’s signature from its issuer is not the same signature as `CertificateVerify`: the first certifies the public key, the second proves this server controls the private key.
6. **Checkout** validates the chain, the name, and the proof. For an ordinarily issued chain, the client checks certificate signatures, validity dates, and constraints on the path to a trust anchor. It checks the requested hostname, verifies `CertificateVerify` with the leaf’s public key, and verifies the server’s `Finished`. These messages are processed in order; the note summarizes the checks rather than implying they all start after the last message arrives.
7. **Checkout** sends its own `Finished`. **Tomcat TLS** verifies it to confirm that checkout derived the same handshake secrets and saw the expected transcript. This is not a client identity check in ordinary one-way HTTPS.
8. **Checkout** sends the **Encrypted HTTP request** using application traffic keys, which are distinct from the handshake keys. The record protection both encrypts the bytes and authenticates them. Modified records fail verification instead of producing modified HTTP.
9. **Tomcat TLS** recovers the HTTP bytes. Tomcat parses them and dispatches the decoded request through Spring MVC’s `DispatcherServlet` to the **Quote controller**. The controller handles an ordinary `postalCode` parameter; it does not handle a TLS record.
10. The **Quote controller** returns the quote. Spring MVC serializes it to JSON, and Tomcat writes the result through **Tomcat TLS**, which sends the **Encrypted HTTP response**. **Checkout** verifies and decrypts the records before `RestClient` exposes the body.

The server’s certificate key signs handshake data; it does not encrypt the HTTP response or, in TLS 1.3, transport a shared secret. The temporary key agreement gives the full handshake *forward secrecy*: later theft of the server’s long-term signing key does not, by itself, let someone decrypt recordings of past connections. It does not help if an attacker steals session keys or reads plaintext from an endpoint.

At the JSSE boundary, `SSLEngine.unwrap(...)` consumes inbound TLS records and `SSLEngine.wrap(...)` produces outbound records from handshake state or application data. A single socket read can contain a fraction of a record or several records. The engine retains protocol state, and the caller manages buffers and retries when there is not enough input or output space. The engine can also expose a delegated task through `getDelegatedTask()` for work such as certificate validation. A completed handshake lets the HTTP layer consume application data; an aborted one can close the connection without the controller ever running.

### See It Yourself

Start the service and run the Java client in a fresh JVM with `-Djavax.net.debug=ssl,handshake` before the main class on the `java` command line. Look for `ClientHello`, `ServerHello`, certificate processing, and `Finished`. To follow path validation on an issued certificate chain, add `-Djava.security.debug=certpath` for a short diagnostic run. These traces are noisy, so leave them off in normal service operation.

For an independent check, open a verified connection with OpenSSL. `-servername` sets SNI; `-verify_hostname` checks the identity. Use both when diagnosing a service with multiple names on one listener.

```bash
openssl s_client -connect localhost:8443 -servername localhost \
  -verify_hostname localhost -verify_return_error \
  -CAfile quotes-local.pem -tls1_3 </dev/null
```

**Key points**
- Boot constructs Tomcat before its HTTPS listener starts accepting connections.
- In the full TLS 1.3 handshake shown here, the peers use temporary key agreement and the server authenticates the handshake with its certificate key.
- JSSE processes TLS records before Tomcat and Spring MVC process HTTP.

## Failures You Will See in Production

A rotation can work in one process and fail in another because certificate validation is a handshake event, not a per-request event. An already-open connection carries requests using keys established earlier. When it closes, the next connection may see a different certificate or an incomplete chain. Test rotation with a full, non-resumed TLS handshake from the caller’s environment, not just an existing pool or a desktop browser. A browser may have a different trust store or already have an intermediate certificate.

Check every place that answers for a name. A *TLS terminator* is the component that receives and decrypts the client’s TLS connection. If that component is an ingress proxy rather than Tomcat, deploying a new keystore to the Java process does not change the certificate checkout sees. Similarly, an ingress fleet can serve a mixture of old and new chains if the rollout is partial. Verify the actual peer, with the right server name, on the network path that failed.

```mermaid
flowchart TD
    R["Quote call fails"] -->|"HTTP status received"| H["Inspect HTTP response"]
    R -->|"No HTTP response"| T["Check TCP and TLS"]
    T -->|"Chain validation fails"| C["Check issuer path and trust"]
    T -->|"Name validation fails"| N["Check URL and SAN"]
    T -->|"Timeout or reset"| L["Check network and peer load"]
```
1. **Quote call fails** starts the investigation. Identify whether checkout actually received an HTTP response from the peer it reached.
2. **HTTP status received** leads to **Inspect HTTP response**. Transport to the responding peer worked; a proxy may still be returning an error from a separate upstream connection.
3. **No HTTP response** leads to **Check TCP and TLS**. Inspect the client exception and peer logs to see whether the failure occurred before or after the handshake.
4. **Chain validation fails** leads to **Check issuer path and trust**. Compare what the server sends with the anchors checkout uses, and inspect certificate dates and the system clock.
5. **Name validation fails** leads to **Check URL and SAN**. Check the requested name, the SNI value, and the certificate selected by the listener. Adding another trusted CA does not fix a name mismatch.
6. **Timeout or reset** leads to **Check network and peer load**. Check whether TCP connected, whether the handshake completed, and whether the response stalled afterward. A timeout alone does not tell you which phase failed.

The first command uses curl’s normal trust configuration. If that configuration does not already trust the lab certificate, certificate validation should fail. The second supplies the lab certificate but uses an address with no matching IP SAN, so name verification should fail. The third is the positive control: it supplies the lab certificate and uses the certified name.

```bash
# Wrong for this lab: the normal trust store has no local anchor.
curl --noproxy '*' 'https://localhost:8443/quote?postalCode=10001'

# Wrong name: the certificate has a DNS SAN, not an IP SAN.
curl --noproxy '*' --cacert quotes-local.pem \
  'https://127.0.0.1:8443/quote?postalCode=10001'

# Right: supply the local anchor and use the certified name.
curl --noproxy '*' --cacert quotes-local.pem \
  'https://localhost:8443/quote?postalCode=10001'
```

Under load, connection reuse changes the cost more than a small change to request size. On a new TCP connection, a normal full TLS 1.3 handshake adds a network round trip before the client sends the first HTTP request. It also uses CPU for key agreement, signing, and verification. If every checkout request creates a new client or a pool goes cold during a fleet restart, many requests pay that cost at once. Measure the rate of new connections, handshake failures, and handshake latency alongside request latency. A quote endpoint can have fast controller timings while callers spend their entire budget getting connected.

A *session ticket* lets a server offer a client a way to authenticate a future connection using a secret derived from the earlier session. *Resumption* is the use of that prior session state to reduce work on a new handshake. It is not the same as reusing an open connection, which avoids a new handshake entirely. Do not assume resumption will work after a restart or when connections move to a different terminator. Also do not assume that resumption implies early data: TLS 1.3 *early data*, or 0-RTT data, is application data the client sends in its first flight, before receiving the server’s handshake response, using keys derived from a pre-shared key. It can be replayed. Keep state-changing checkout calls out of early data unless the full system has a deliberate replay policy.

Budget for connections and requests separately. The example’s `connectTimeout` applies to establishing a new connection, not to a call using an existing one. The request factory’s `setReadTimeout` configures a Spring-managed timer for the exchange. On expiry, Spring cancels the pending response or closes the response body stream if it is already available. This can interrupt a stalled body read, but it is not a per-read idle timeout or a deadline for the whole checkout workflow. A checkout workflow needs its own end-to-end deadline. Retrying an expired certificate or a name mismatch cannot repair it. Retrying every timeout during saturation can multiply the connection load that caused the timeouts.

**Key points**
- Verify rotations with fresh connections from the caller’s environment.
- Measure connection and handshake costs separately from controller latency.
- Fix identity and trust failures rather than retrying them.

## What HTTPS Is NOT

### Not Permission to Skip Verification

The tempting workaround for a certificate error is `curl -k`, which disables certificate verification. It answers “can I connect if I stop checking identity?” That is not a successful HTTPS test. Use the correct name and configure the intended CA or local certificate instead.

```bash
# Wrong: suppresses the checks this test is meant to exercise.
curl -k 'https://localhost:8443/quote?postalCode=10001'

# Right: keep verification and supply the lab trust anchor.
curl --cacert quotes-local.pem \
  'https://localhost:8443/quote?postalCode=10001'
```

### Not Encryption Beyond the TLS Peer

If a proxy terminates TLS, it can read the request. The proxy-to-application connection is separate, with its own transport policy. Use HTTPS for the upstream hop when it also needs protection, and have the proxy verify the upstream name and chain. An HTTPS connection from checkout to the proxy says nothing about whether the proxy used HTTPS to reach Tomcat.

### Not Application Authorization

A verified HTTPS connection assures checkout that it reached an endpoint authorized for `quotes.example.com`. It does not tell the quote service which customer checkout represents or whether that customer may see a negotiated price. Even mTLS identifies a client certificate holder; the application still needs a policy connecting that identity to permitted actions. TLS also does not redact postal codes from access logs after a server decrypts the request.

```mermaid
flowchart LR
    C["Checkout"] -->|"Verified HTTPS"| P["Edge proxy"]
    P -->|"Separate upstream hop"| S["Quote service"]
    S -->|"Check caller permissions"| A["Return or deny quote"]
```
1. **Checkout** uses **Verified HTTPS** to authenticate the **Edge proxy** for the requested name and protect the bytes as far as that proxy.
2. The **Edge proxy** decrypts those bytes and uses a **Separate upstream hop** to reach the **Quote service**. That hop needs its own security decision; it does not inherit the first connection’s keys or verification.
3. The **Quote service** must **Check caller permissions** using the identity the application accepts on that hop. **Return or deny quote** is an application decision, not a result of encryption.

**Key points**
- Disabling verification removes the identity guarantee.
- TLS protection ends at the peer that decrypts the connection.
- A trusted transport does not grant permissions or protect application logs.

## Putting It All Together

For the quote service, first decide who owns the public name and where its TLS connection ends. In the local exercise, `localhost:8443` ends at Tomcat, the keystore contains the private key, and checkout trusts `quotes-local.pem`. In a deployment with an edge proxy, verify the public name at that proxy and document how the proxy authenticates the next hop. The controller need not change when you move the termination point, but the protection on each hop can change.

```mermaid
flowchart LR
    I["Choose name and TLS endpoint"] --> K["Install key and serving chain"]
    K --> C["Configure caller trust"]
    C --> V["Test full verified handshake"]
    V --> M["Monitor and verify rotation"]
```
1. **Choose name and TLS endpoint** pins down what name checkout will verify and which process is responsible for presenting the certificate.
2. **Install key and serving chain** gives that process the private key, the leaf that covers the name, and the necessary intermediates. Keep the private key at the endpoint.
3. **Configure caller trust** ensures checkout has the intended anchor. Keep hostname verification enabled rather than broadening trust to compensate for a bad name.
4. **Test full verified handshake** exercises the production hostname, network path, and trust policy without reusing a connection or resuming a session. Test a wrong name and a missing anchor too; both should fail before HTTP.
5. **Monitor and verify rotation** means tracking expiration and handshake failures, then testing the replacement with full, non-resumed handshakes across the serving fleet. Compare those signals with HTTP status and latency to find the failing layer.

When the next rotation produces a checkout error, ask first: “Did I receive an HTTP status?” If not, the controller may never have seen the request. Run a verified handshake against the same listener, inspect the chain it actually serves, and compare it with checkout’s trust policy. If the leaf and key are correct but an intermediate is missing, restore the serving chain. Do not change the controller, retry the error indefinitely, or tell checkout to accept certificates it cannot verify.

**Key points**
- Make the name, the terminating peer, and its trust policy explicit.
- Test both successful verification and rejection before relying on a deployment.
- Diagnose connection failures at the layer that produced them.
