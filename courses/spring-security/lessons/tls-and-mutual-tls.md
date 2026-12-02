# TLS and Mutual TLS

At 09:40 on a Tuesday, Pricing stopped getting responses from Orders. Neither service had deployed. Pricing's client certificate had expired nine minutes earlier, and new connections were failing before Orders received an HTTP request. There was no `401` to count and no controller log to search.

Before the switch to certificates, Pricing and Reporting both called Orders with the same API key. Orders knew that a caller had the key, not which service was calling. Replacing it meant coordinating every caller, including jobs the team had forgotten about.

With separate certificates, Orders could give Pricing permission to read orders without giving Reporting the same access. That isolation depended on two rules: the issuer had to give each workload its own identity, and Orders had to check that full identity rather than a name another team could reuse.

The outage exposed a different gap. The renewal job had written a replacement certificate, but Pricing was still using the one it had loaded at startup. The file had changed; the running client had not. The fix was to replace the client without dropping its in-flight calls, then verify which certificate Orders actually saw.

**Mutual TLS (mTLS) uses certificates and proof of possession of their private keys to authenticate both peers in a full TLS handshake, before either peer in this setup processes HTTP.**

## Why a Server Certificate Authenticates Only One Side

Transport Layer Security (TLS) encrypts traffic and detects tampering between two endpoints. In ordinary HTTPS, the client checks that the server certificate chains to a trusted issuer and that it names the host in the URL. The server proves it holds the matching private key. The server does not learn a certificate-based client identity; it can still authenticate an HTTP credential later.

An X.509 certificate binds a public key to names and attributes under an issuer's signature. A certificate authority (CA) issues certificates. A trust anchor is a CA certificate that you configure as a starting point for trust. A peer can present its own certificate, called the *leaf*, and any intermediate certificates needed to link the leaf to an anchor. Sending a CA certificate does not make the receiver trust it.

To authenticate the client during the initial handshake, Orders sends `CertificateRequest`. Pricing presents its certificate and signs the handshake transcript, the record of messages exchanged so far. The signature proves that Pricing can use the private key; the key itself never travels over the connection. The request alone proves nothing: a server can ask for a certificate without requiring one.

```mermaid
flowchart LR
    A["Pricing connects"] --> B["Orders presents its identity"]
    B --> C["Pricing checks Orders and its hostname"]
    C --> D["Pricing presents its identity"]
    D --> E["Orders checks Pricing"]
    E --> F["Orders can process HTTP"]
```

1. **Pricing connects** to Orders on port `8443` and starts a full handshake.
2. **Orders presents its identity** and proves it holds its private key. In the same server flight, Orders requests a client certificate.
3. **Pricing checks Orders and its hostname** by validating the chain, checking the name in the URL, and verifying the handshake proof.
4. **Pricing presents its identity** with its own certificate and signature. Both peers finish the handshake by verifying that they agree on the transcript.
5. **Orders checks Pricing** against its client trust configuration and verifies Pricing's proof. A missing or unacceptable client certificate fails this handshake.
6. **Orders can process HTTP** once TLS succeeds. It still has to decide whether Pricing may perform the requested operation.

Use mTLS when a workload, such as a service or a scheduled job, needs an identity that the receiver can verify independently of the network it came from. It costs more than ordinary HTTPS: another credential to issue and renew, another chain and signature to verify in a full handshake, and another place where connections can fail. Reuse connections so that cost is not paid on every request. A resumed handshake can reuse previous authentication and omit the certificate exchange; it is not a fresh test of installed credentials.

**Key points**
- Ordinary certificate-based HTTPS authenticates the server; full mTLS authenticates both peers.
- A trusted chain binds a name to a public key; the handshake proves possession of the matching private key.
- A successful handshake admits the connection, not every HTTP request on it.

## Configuring Both Directions

Use Java 25 and Spring Boot 4.2.0 with `spring-boot-starter-webmvc` and `spring-boot-starter-security` in Orders, and `spring-boot-starter-restclient` in Pricing. The examples use Boot's named SSL bundles, Framework's `RestClient`, and Spring Security 7.2. They are not a Boot 2.x recipe.

A Subject Alternative Name (SAN) is a certificate extension that carries names such as a DNS name or a URI. Orders needs a DNS SAN for `localhost` in the demo. Pricing needs a URI SAN, `spiffe://commerce.example/ns/orders/sa/pricing`. SPIFFE defines a workload identifier of this form: the authority, `commerce.example`, names a *trust domain*, and the path names the workload within it. An X.509 SVID is a certificate and chain that carry a SPIFFE identity and satisfy the SPIFFE profile. The demo uses a lab-issued certificate with a SPIFFE-form URI; it does not implement the SPIFFE issuance or validation profile.

Create two short-lived lab CAs so that the client and server do not have to trust the same issuers. Extended Key Usage, or EKU, marks each leaf for its intended purpose. Run these Bash commands in a private lab directory; the CA keys do not go to either app.

```bash
umask 077
mkdir -p certs

for issuer in server client; do
  openssl req -x509 -newkey rsa:3072 -noenc -sha256 -days 30 \
    -subj "/CN=Lab ${issuer} CA" \
    -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
    -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout "${issuer}-ca.key" -out "certs/${issuer}-ca.crt"
done

for workload in orders pricing; do
  openssl req -new -newkey rsa:2048 -noenc -subj "/CN=${workload}" \
    -keyout "certs/${workload}.key" -out "${workload}.csr"
done

cat > orders.ext <<'EOF'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost
EOF

cat > pricing.ext <<'EOF'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=clientAuth
subjectAltName=URI:spiffe://commerce.example/ns/orders/sa/pricing
EOF

openssl x509 -req -in orders.csr -CA certs/server-ca.crt -CAkey server-ca.key \
  -CAcreateserial -days 7 -sha256 -extfile orders.ext -out certs/orders.crt
openssl x509 -req -in pricing.csr -CA certs/client-ca.crt -CAkey client-ca.key \
  -CAcreateserial -days 7 -sha256 -extfile pricing.ext -out certs/pricing.crt
```

In the Orders `application.yml`, `server.ssl.bundle` selects the server identity and its client trust anchors. `client-auth: need` requires a client certificate on the connector. `want` requests one but allows an absent certificate; `none` does not request one in the initial handshake. An invalid certificate presented under `want` still fails validation. A connector is Tomcat's network entry point, not a setting scoped to an HTTP path.

```yaml
server:
  port: 8443
  ssl:
    bundle: orders-server
    client-auth: need
spring:
  ssl:
    bundle:
      pem:
        orders-server:
          reload-on-update: true
          keystore:
            certificate: file:./certs/orders.crt
            private-key: file:./certs/orders.key
          truststore:
            certificate: file:./certs/client-ca.crt
```

In Pricing's `application.yml`, reverse the trust direction. Pricing presents its own key pair and trusts the CA that issues Orders' server certificate. Use the `https://localhost:8443` URL for the demo so the name matches. Run both apps with the `certs` directory at the configured location, or adjust the paths separately.

```yaml
spring:
  ssl:
    bundle:
      pem:
        orders-client:
          reload-on-update: true
          keystore:
            certificate: file:./certs/pricing.crt
            private-key: file:./certs/pricing.key
          truststore:
            certificate: file:./certs/server-ca.crt
```

```mermaid
flowchart LR
    A["Pricing client identity"] --> B["Orders trusts the Client CA"]
    C["Orders server identity"] --> D["Pricing trusts the Server CA"]
    B --> E["Orders checks the workload URI"]
    D --> F["Pricing checks localhost"]
```

1. **Pricing client identity** is Pricing's leaf and private key. Pricing sends the certificate and proves possession of the key; **Orders trusts the Client CA** and validates the chain against it.
2. **Orders server identity** is Orders' leaf and private key. Orders sends the certificate and proves possession of the key; **Pricing trusts the Server CA** and validates the chain against it.
3. **Orders checks the workload URI** after TLS, when Spring Security maps the client certificate to an application account.
4. **Pricing checks localhost** during TLS endpoint identification, which checks that the server certificate names the intended host in addition to having a trusted chain.

A subject common name, or CN, is not a unique workload identity. The wrong configuration below maps every trusted leaf with `CN=pricing` to the same account, even across different trusted CAs. The chain's validity does not make the lookup key unique.

```java
package com.example.tls;

import org.springframework.security.config.annotation.web.builders.HttpSecurity;

public final class CnOnlyIdentity {
    public void configure(HttpSecurity http) throws Exception {
        http.x509(x509 -> x509.subjectPrincipalRegex("CN=(.*?)(?:,|$)")); // Ignores the trust domain.
    }
}
```

Instead, read the URI SAN from the leaf. This extractor requires exactly one URI SAN and rejects missing, malformed, or ambiguous input. The account store looks up the entire URI, not its last path segment. The CA must also enforce issuance policy: it must bind a workload to its approved URI and reject requests for another team's names. A different team can use the same final `pricing` segment without inheriting this account. If two trusted CAs can both issue the *same full URI*, however, the lookup still collides. Add roots to this listener only if they are entitled to issue these identities. For independent trust domains, isolate listeners and their roots, or use validation that binds each domain's namespace to its approved anchors. An issuer name string is not proof of that binding.

```java
package com.example.tls;

import java.security.cert.CertificateParsingException;
import java.security.cert.X509Certificate;
import java.util.Collection;
import java.util.List;

import org.springframework.security.authentication.BadCredentialsException;
import org.springframework.security.web.authentication.preauth.x509.X509PrincipalExtractor;

public final class WorkloadUriExtractor implements X509PrincipalExtractor {
    @Override
    public Object extractPrincipal(X509Certificate certificate) {
        Collection<List<?>> names;
        try {
            names = certificate.getSubjectAlternativeNames();
        } catch (CertificateParsingException failure) {
            throw new BadCredentialsException("Invalid client SAN", failure);
        }

        String workloadUri = null;
        if (names != null) {
            for (List<?> name : names) {
                if (!Integer.valueOf(6).equals(name.get(0))) {
                    continue;
                }
                if (workloadUri != null || !(name.get(1) instanceof String uri)) {
                    throw new BadCredentialsException("Expected one client URI SAN");
                }
                workloadUri = uri;
            }
        }
        if (workloadUri == null) {
            throw new BadCredentialsException("Missing client URI SAN"); // No CN fallback.
        }
        return workloadUri;
    }
}
```

Use one `SecurityFilterChain` that matches all requests. Grant a precise method and path to the account with `orders:read`, then deny everything else. A chain scoped with `securityMatcher("/internal/**")` would not cover other routes: if no later chain matches, Spring Security does not protect that request. If you need multiple chains, put an unscoped deny-all chain last.

```java
package com.example.tls;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
public class OrdersSecurity {
    @Bean
    SecurityFilterChain ordersChain(HttpSecurity http, UserDetailsService workloads)
            throws Exception {
        http.sessionManagement(session ->
                session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
            .x509(x509 -> x509
                .x509PrincipalExtractor(new WorkloadUriExtractor())
                .userDetailsService(workloads))
            .authorizeHttpRequests(auth -> auth
                .requestMatchers(HttpMethod.GET, "/internal/orders").hasAuthority("orders:read")
                .anyRequest().denyAll()); // No unmatched route is open.
        return http.build();
    }

    @Bean
    UserDetailsService workloads() {
        return new InMemoryUserDetailsManager(
            User.withUsername("spiffe://commerce.example/ns/orders/sa/pricing")
                .password("{noop}unused-by-x509")
                .authorities("orders:read")
                .build());
    }
}
```

The password field is not used by X.509 pre-authentication; this chain does not enable password login. Adding `permitAll()` for `/internal/health` would not let a certificate-less probe reach it on this connector. Give the probe a provisioned certificate and a narrow rule, or expose health on a separate, restricted listener with an explicit security policy.

**Key points**
- Each side presents its own identity and configures trust for the other side.
- Map an exact URI SAN to an account and restrict which issuers can assign that URI.
- Cover every HTTP route explicitly; no route rule can waive connector-level client authentication.

## Under the Hood

At startup, Boot's `SslAutoConfiguration` makes named bundles available through `SslBundles`. An `SslBundle` supplies key and trust material: the key manager selects the local certificate and key; the trust manager validates the peer. Calling `createSslContext()` initializes a new `SSLContext` with those managers. The context is a factory for TLS connections and holds session state used for resumption. It is not a live reference to the PEM files.

Boot applies the `orders-server` bundle and `client-auth: need` to embedded Tomcat's TLS configuration. Boot creates Tomcat in `onRefresh()` but does not open the connector's port there. `WebServerStartStopLifecycle` starts the listener during `finishRefresh()`, after non-lazy singletons are built. The connector has TLS configuration ready when peers arrive; it does not perform a handshake at startup.

On Tomcat's nonblocking I/O connector, an acceptor accepts a socket, and a poller watches for readiness. A socket processor drives `SecureNioChannel.handshake()`, which uses JSSE's `SSLEngine` to consume and produce TLS records. JSSE is the Java Secure Socket Extension, the JDK's TLS implementation in this setup. The engine keeps state for one connection and can advance over several reads and writes. There is no servlet thread blocked on that connection for the entire handshake.

```mermaid
sequenceDiagram
    participant P as Pricing
    participant T as Tomcat
    participant J as JSSE
    participant S as Security
    participant O as Orders
    P->>T: Connect and send ClientHello
    T->>J: Drive server TLS engine
    T-->>P: Send server flight
    P->>P: Check Orders and hostname
    P->>T: Send client flight
    T->>J: Process client credentials
    J-->>T: TLS ready with peer chain
    P->>T: Send GET over TLS
    T->>S: Dispatch HTTP request
    S->>T: Read certificate attribute
    T-->>S: Return client chain
    S->>S: Map URI and check orders access
    S->>O: Invoke allowed handler
```

1. **Pricing** connects and sends `ClientHello`. In this full TLS 1.3 handshake it offers a key share, which supplies public material for computing handshake keys.
2. **Tomcat** drives the **JSSE** server engine using the TLS configuration selected for the connection.
3. **Tomcat** sends the server flight. `ServerHello` carries the server's key share. The subsequent encrypted messages are `EncryptedExtensions`, `CertificateRequest`, `Certificate`, `CertificateVerify`, and `Finished`.
4. **Pricing** checks the Orders chain and requested hostname. It verifies `CertificateVerify`, the server's signature over the handshake transcript, and `Finished`, which authenticates the transcript with a handshake-derived key.
5. **Pricing** sends its encrypted client flight: `Certificate`, `CertificateVerify`, and `Finished`.
6. **Tomcat** passes the client flight to **JSSE**. With the default JDK PKIX trust validation, the trust manager checks for an acceptable path to a configured anchor. PKIX defines certificate path validation rules, including validity and CA constraints. JSSE also verifies the client's handshake signature and `Finished`.
7. **JSSE** completes TLS, making the peer chain available in the `SSLSession`. If trust validation or proof of possession fails, the connector cannot dispatch an HTTP request from that handshake.
8. **Pricing** sends `GET /internal/orders` over the established TLS connection. This example does not use early data.
9. **Tomcat** parses HTTP and dispatches a servlet request to the **Security** filter chain.
10. **Security** uses `X509AuthenticationFilter` to read `jakarta.servlet.request.X509Certificate`.
11. **Tomcat** exposes the client chain as an `X509Certificate[]` with the leaf first. The filter does not run PKIX validation again.
12. **Security** passes the leaf to `WorkloadUriExtractor`. The filter submits a `PreAuthenticatedAuthenticationToken` to the authentication manager. `PreAuthenticatedAuthenticationProvider` uses `UserDetailsByNameServiceWrapper` for the configured account lookup. On success, the filter sets the authenticated account in the `SecurityContext`, which holds the current request's authentication. The authorization rule then checks for `orders:read`.
13. **Orders** runs the handler only if authorization permits it. A trusted certificate without an authorized identity cannot read the orders.

The client trust manager and HTTPS endpoint identification do different jobs. The former checks the chain; the latter checks the hostname in this JDK HTTPS client. A trust-all manager is wrong even if hostname checking remains enabled: an untrusted issuer can put the expected hostname on its own certificate. Disabling endpoint identification instead leaves you trusting otherwise acceptable certificates for the wrong host. Keep both checks.

### See It Yourself

Start the JVM with `-Djavax.net.debug=ssl:handshake` and use the `curl` commands in the final section. Look for `CertificateRequest`, the certificate messages, and the point at which a failing connection stops. On Orders, `logging.level.org.apache.tomcat.util.net=DEBUG` helps diagnose failures before servlet dispatch. Disable the extra logging when done; it is noisy and can expose identifying material.

Break at `X509AuthenticationFilter#getPreAuthenticatedPrincipal` and then `PreAuthenticatedAuthenticationProvider#authenticate` to follow the successful handoff. With no client certificate, a fresh connection to this listener should reach neither breakpoint.

**Key points**
- Boot configures TLS before listening; Tomcat and JSSE negotiate it per connection, before servlet dispatch.
- JSSE validates peer credentials; Tomcat exposes the chain; Spring Security maps it and checks access.
- No HTTP status from this connector is a useful clue that the failure happened before HTTP.

## Operating Certificates Without Downtime

Short-lived certificates help only if renewal beats expiry and the running processes load the new material. Automate issuance when you have more than a few workloads. For example, cert-manager can renew Kubernetes certificate Secrets, SPIRE can attest workloads and deliver short-lived SVIDs through the SPIFFE Workload API, and Vault PKI can issue short-lived leaves under constrained roles. In every case, check who can request the Pricing identity, how the files or credentials reach the process, and what reloads them. An issuer reporting success does not prove the application switched.

On Orders, embedded Tomcat supports reloading the external PEM bundle selected by `server.ssl.bundle`. Successful reload changes the material available for future full handshakes, not established connections. Replacing a directly configured PKCS12 file is not equivalent to reloading the connector. On Pricing, the bundle's file watcher can publish an updated bundle, but it cannot mutate a previously created `SSLContext` or move established connections to it.

The wrong client implementation injects a singleton `RestClient` built from the first bundle and assumes `reload-on-update` updates it. Instead, subscribe using `SslBundles.addBundleUpdateHandler`, build a new context and HTTP client for each bundle generation, and publish the new `RestClient` atomically. A generation is one client and its connection pool. Orders continues to accept the old and replacement Pricing leaves during a planned renewal because both are valid, chain to the trusted CA, and carry the approved URI.

```java
package com.example.tls;

import java.net.http.HttpClient;
import java.time.Duration;
import java.util.concurrent.atomic.AtomicReference;

import org.springframework.boot.ssl.SslBundle;
import org.springframework.boot.ssl.SslBundles;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public final class RotatingOrdersClient {
    private static final String BUNDLE = "orders-client";
    private final AtomicReference<RestClient> active = new AtomicReference<>();

    public RotatingOrdersClient(SslBundles bundles) {
        synchronized (this) {
            bundles.addBundleUpdateHandler(BUNDLE, this::replace);
            replace(bundles.getBundle(BUNDLE));
        }
    }

    private synchronized void replace(SslBundle bundle) {
        HttpClient transport = HttpClient.newBuilder()
            .sslContext(bundle.createSslContext())
            .connectTimeout(Duration.ofSeconds(3))
            .version(HttpClient.Version.HTTP_1_1)
            .build();
        JdkClientHttpRequestFactory requests = new JdkClientHttpRequestFactory(transport);
        requests.setReadTimeout(Duration.ofSeconds(5));
        RestClient next = RestClient.builder()
            .baseUrl("https://localhost:8443")
            .requestFactory(requests)
            .build();
        active.set(next); // New calls pick the new pool.
    }

    public String readOrders() {
        return active.get().get()
            .uri("/internal/orders")
            .retrieve()
            .body(String.class);
    }
}
```

Calling code injects `RotatingOrdersClient`, not the current delegate. The atomic swap does not interrupt a call already using the old delegate. This small example does not manage retirement explicitly: in production, track in-flight calls per generation, drain them with a deadline, then shut down the retired `HttpClient`. Do not shut it down in the swap itself. Stage matching key and certificate files and coordinate publication so the watcher does not see a partial pair. Preserve the last good generation on build failure, report the failure, and test the publication method with the actual mounted filesystem.

```mermaid
flowchart LR
    A["Issue replacement leaf"] --> B["Build candidate client generation"]
    B -->|Build fails| C["Keep old generation and alert"]
    B -->|Build succeeds| D["Switch new calls to new pool"]
    D --> E["Verify a full handshake and leaf serial"]
    D --> F["Drain old calls"]
    F --> G["Retire old pool"]
```

1. **Issue replacement leaf** before the active certificate expires, with a new key and the same authorized URI.
2. **Build candidate client generation** with the replacement materials, a fresh context, and a fresh pool, without changing the active reference.
3. On a build failure, **Keep old generation and alert**. It buys recovery time only while the old credentials remain usable.
4. On build success, **Switch new calls to new pool**. A successful build is not proof that Orders will accept the client.
5. **Verify a full handshake and leaf serial** with a canary call through the running Pricing process. At Orders, compare the observed leaf's issuer and serial, or its certificate fingerprint, with the issued replacement. A successful request over an old pool or a resumed session proves too little.
6. **Drain old calls** on the previous pool while new calls use the replacement. During a fleet rollout, verify each instance; a single canary cannot speak for the rest.
7. **Retire old pool** after the last old call finishes or the drain deadline expires. Retain a known-good rollback option during planned rotation, but do not roll back to a compromised key.

### Rotate Trust Before Identity

Leaf renewal keeps the trust anchor unchanged. CA rotation changes which chains the peer accepts. For a planned client CA rotation, first distribute an Orders trust bundle containing both the old and new public CA certificates. Verify that every Orders instance accepts a canary issued by the new CA. Then switch Pricing and other callers to leaves under the new CA, verify what the servers see on fresh connections, and remove the old anchor after the fleet has migrated and old sessions have drained. For a server CA rotation, reverse the roles: widen Pricing's trust first, switch Orders' chain second, narrow Pricing's trust last.

A bundle with two anchors is appropriate only when both are authorized to issue those identities. A cross-signed chain, where an issuer also has a certificate signed by another CA, can bridge clients that still trust the old anchor. It adds path and chain-selection complexity: test the chains the deployed clients actually build, not just a test with both roots installed. Neither overlap nor cross-signing is safe as a default response to a compromised CA. Remove or isolate the compromised trust path, issue from a clean authority, and accept that some traffic may fail until peers update.

Default SunJSSE trust validation does not enable revocation checks. If your response depends on a certificate revocation list or an online certificate status check, configure PKIX revocation explicitly and test what happens when the status source is unavailable. Revocation on a full handshake does not evict existing connections or guarantee a fresh check on resumption. For immediate containment, block the affected trust or identity, close live connections, and invalidate resumable state or replace the affected TLS endpoints. Monitor deployed certificate expiry and handshake failure rate separately from HTTP errors, and stagger reloads so the fleet does not open all its fresh connections at once.

**Key points**
- File reload is not client reload: replace the context and pool, then verify the leaf on a full handshake.
- For planned CA changes, widen trust first, rotate leaves second, and narrow trust last.
- Compromise calls for an explicit cutoff of trust, live connections, and resumption, not a normal overlap window.

## What TLS and Mutual TLS Is NOT

```mermaid
flowchart LR
    A["Workload certificate"] --> B["Workload identity"]
    C["Proxy terminates TLS"] --> D["A separate backend hop"]
    B --> E["Authorization checks the operation"]
```

1. **Workload certificate** establishes **Workload identity** when verified and mapped. It does not identify the person who initiated the call.
2. **Proxy terminates TLS** means the original connection ends there. **A separate backend hop** has its own encryption and authentication policy.
3. **Workload identity** is an input to **Authorization checks the operation**. The credential does not make the operation permissible on its own.

### Not the End User's Identity by Default

Pricing might act for a finance employee or for a scheduled job. Its certificate cannot distinguish those cases. If a decision depends on the employee or tenant, authenticate that identity separately and enforce the user or tenant permission as well as the workload permission.

### Not End-to-End Encryption by Default

If a load balancer terminates mTLS, the backend does not verify the original client's private-key proof. Backend mTLS may authenticate the balancer instead. If the balancer forwards identity in a header, treat it as a proxy assertion: strip caller-supplied copies, set it only after successful verification, authenticate the forwarding hop, and block direct backend access. The X.509 filter shown reads a servlet certificate attribute, not an arbitrary forwarded header. Use TLS passthrough if Orders must verify the original caller directly.

### Not a Replacement for Authorization

A workload trusted to connect is not necessarily allowed to read orders, and a workload allowed to read orders need not be allowed to cancel one. The TLS policy verifies the credential; the route rule checks the operation. Domain checks may still restrict which orders the caller may see.

**Key points**
- A workload certificate does not identify the user behind the call.
- TLS protects the hop on which it runs.
- Authentication establishes who is calling; authorization decides what that caller may do.

## Putting It All Together

Give the authorized route a handler so a successful test proves more than the absence of a TLS error. Place it in the Orders application alongside the security configuration.

```java
package com.example.tls;

import java.util.List;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InternalOrdersController {
    @GetMapping("/internal/orders")
    public List<String> orders() {
        return List.of("order-1042");
    }
}
```

```bash
# Valid TLS, mapped identity, allowed operation: expect HTTP 200.
curl --silent --show-error --include --cacert certs/server-ca.crt \
  --cert certs/pricing.crt --key certs/pricing.key \
  https://localhost:8443/internal/orders

# Client certificate absent: expect a TLS failure, not an HTTP status.
curl --verbose --cacert certs/server-ca.crt \
  https://localhost:8443/internal/orders

# Valid TLS, mapped identity, no matching allow rule: expect HTTP 403.
curl --silent --show-error --include --cacert certs/server-ca.crt \
  --cert certs/pricing.crt --key certs/pricing.key \
  https://localhost:8443/outside
```

```mermaid
flowchart LR
    A["Full handshake"] -->|Fails| B["No HTTP response"]
    A -->|Succeeds| C["Extract URI and look up account"]
    C --> D["Check method path and authority"]
    D -->|Denied| E["No controller call"]
    D -->|Allowed| F["Return order-1042"]
```

1. **Full handshake** checks both peers' certificates and their key proofs, and the client checks the Orders hostname.
2. If it fails, **No HTTP response** comes from this connector. Inspect client TLS diagnostics and Tomcat logs rather than starting with route configuration.
3. If it succeeds, **Extract URI and look up account** maps the trusted leaf to an application principal. An unmapped identity does not acquire `orders:read`.
4. **Check method path and authority** requires `GET /internal/orders` and `orders:read`; the default is denial.
5. On denial, **No controller call** occurs. The `/outside` test reaches HTTP but is denied despite having the same valid credential as the successful call.
6. On allowance, **Return order-1042** confirms that TLS, identity mapping, and authorization all worked.

For the final negative test, issue a lab client leaf under the trusted Client CA with a different URI and `CN=pricing`. TLS should succeed, but reading orders should fail. That separates the issuer's trust decision from the application's identity and access decisions. For a rotation rehearsal, renew the real Pricing leaf, call Orders through the already-running Pricing process, and observe the new serial at Orders. A `curl` success with the new file alone cannot prove that Pricing stopped using the old one.

**Key points**
- Test transport rejection, unknown identity, and HTTP denial independently.
- Default-deny route coverage matters even when every connecting peer has a trusted certificate.
- A rotation is complete when the running fleet presents the replacement on fresh handshakes and retires the old material.
