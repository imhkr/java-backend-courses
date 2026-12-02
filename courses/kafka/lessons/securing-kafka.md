# Securing Kafka

Orders API writes an event to `orders.created` when a customer places an order. Fulfillment reads that event and starts packing. `orders.created` is a *topic*, a named stream of records served by Kafka servers called *brokers*. In staging, both services connect with the same username because it was the fastest way to get the first order through.

Then an engineer runs a diagnostic reader with that username and Fulfillment’s *consumer group ID*. A consumer group is a set of readers that share work and track their position in a topic. Kafka admits the diagnostic reader, redistributes some work to it, and slows down the real Fulfillment service. The diagnostic reader didn’t need a different client library to do this. It used an identity that already had permission.

The team gives Orders API and Fulfillment separate identities. Orders API can publish to `orders.created` but cannot join Fulfillment’s group. Fulfillment can read that topic under `fulfillment-v1` but cannot publish. Both services verify the broker’s certificate chain and the hostname they dialed. If either check fails, the client stops before sending Kafka application requests on that connection.

The result is testable: a valid Orders API login can publish an order, but that same login cannot publish to a topic outside its grant. The team can now investigate a rejected request without guessing whether the network, the login, or the permission failed.

**Securing Kafka means verifying the broker, protecting traffic in transit, authenticating the client, and checking the principal, source host, operation, and resource when Kafka requires authorization.**

## Decide Who Can Do What

Start with a sentence you can turn into a test: “Orders API may write to `orders.created`.” That sentence names a *principal*, the identity Kafka uses for permission checks; an *operation*, such as `Write`; and a *resource*, such as a topic or consumer group. An *access control list*, or ACL, is a set of rules that let Kafka make those checks.

Separate authentication from authorization. *Authentication* establishes who is on the connection. *Authorization* decides what that identity can do. If two services share a credential, authentication gives Kafka the same principal for both. An ACL cannot recover the distinction the login discarded.

A *listener* is a named network endpoint with a protocol configuration. The client listener in this lesson uses Transport Layer Security (TLS) to encrypt traffic and verify the broker’s certificate. Inside the encrypted connection, Kafka uses Simple Authentication and Security Layer (SASL) with SCRAM, a challenge-response mechanism that proves the client knows a password without sending the password in the exchange.

```mermaid
flowchart LR
    O["Orders API"] --> C["Client listener"]
    F["Fulfillment"] --> C
    C --> A["ACL check"]
    A -->|Allowed topic operation| T["orders.created"]
    A -->|No applicable permission| D["Denied"]
```
1. **Orders API** connects to the **Client listener** with its own credential so Kafka can identify requests from the publishing service.
2. **Fulfillment** uses the same **Client listener** with a different credential. Sharing an endpoint does not require sharing an identity.
3. The **Client listener** establishes a protected, authenticated connection. Kafka carries that connection’s principal into the **ACL check** for requests that need authorization.
4. The **ACL check** permits the relevant operation on **orders.created**: writing for Orders API and reading for Fulfillment. A request to join a group needs a separate check on that group.
5. The **ACL check** returns **Denied** when the principal lacks permission for the operation. A valid login does not change that result.

Make the initial rules literal: name `orders.created` instead of granting access to all topics whose names start with `orders.`. A *prefixed ACL* matches every resource whose name begins with a string, including resources created later. Prefixes fit a deliberately delegated namespace, such as topics owned by one team under an enforced naming convention. They are a poor substitute for deciding who owns the next topic.

Design the consumer grant separately. `Read` on a topic lets Fulfillment fetch records; `Read` on `fulfillment-v1` lets it participate in that group. Neither grant replaces the other. The group is a resource in its own right because joining it changes how work is distributed, even before the new member reads a record.

**Key points**
- Use a distinct principal for each workload whose permissions or revocation needs differ.
- Express every grant as a principal, an operation, and a resource.
- Give consumers both the topic permission and the intended group permission.

## Configure Kafka and the Java Service

This example adds a client listener to an existing Kafka 4.4 cluster with three brokers and dedicated controllers. In *KRaft*, a quorum of controllers agrees on cluster metadata changes, including ACL and SCRAM credential changes. The example assumes the cluster already has an `INTERNAL` broker listener, a `CONTROLLER` listener, and a privileged operator identity. The internal connections use *mutual TLS*: both sides present certificates. Keep their existing trust, credentials, and permissions in place.

```mermaid
flowchart LR
    O["Operations host"] --> I["Internal listener"]
    I --> B["Broker"]
    B -->|Forward applicable administrative requests| Q["Active KRaft controller"]
    J["Java service"] --> C["Client listener"]
    C --> B
```
1. The **Operations host** connects to the **Internal listener** with a dedicated operator certificate. This path exists before the new application identities are provisioned.
2. The **Internal listener** delivers operator requests to a **Broker**. The broker authenticates the operator; the application credentials do not confer this access.
3. The **Broker** forwards applicable administrative requests to the **Active KRaft controller**. The resulting metadata changes are replicated through the controller quorum. Published records do not take this path.
4. The **Java service** connects to the **Client listener** using TLS and SCRAM. It can reach this listener without network access to the controller.
5. The **Client listener** delivers application requests to a **Broker**, where the service principal is checked against the applicable permissions.

### Configure the broker listener

Set the authorizer on every broker and controller. The *authorizer* is the Kafka component that evaluates permission rules. Keep the policy closed when no ACL covers a resource. This is the desired configuration for an already secured cluster, not an instruction to enable authorization on a live cluster before provisioning its internal identities.

```properties
authorizer.class.name=org.apache.kafka.metadata.authorizer.StandardAuthorizer
allow.everyone.if.no.acl.found=false
```

Merge the following into `server.properties` on broker 1. Retain the rest of the KRaft and internal TLS settings and use each broker’s own addresses on the other brokers. A *keystore* holds the broker’s private key and certificate chain. Here it is a PKCS#12 file. The separate properties file referenced by `FileConfigProvider` supplies the keystore and key passwords; mount it so only the broker process can read it.

```properties
listeners=INTERNAL://10.0.0.11:9093,CLIENT://0.0.0.0:9094
advertised.listeners=INTERNAL://broker-1.internal.example.net:9093,CLIENT://broker-1.kafka.example.net:9094
listener.security.protocol.map=INTERNAL:SSL,CONTROLLER:SSL,CLIENT:SASL_SSL
inter.broker.listener.name=INTERNAL
controller.listener.names=CONTROLLER

listener.name.client.sasl.enabled.mechanisms=SCRAM-SHA-512
listener.name.client.scram-sha-512.sasl.jaas.config=org.apache.kafka.common.security.scram.ScramLoginModule required;
listener.name.client.ssl.client.auth=none

config.providers=secrets
config.providers.secrets.class=org.apache.kafka.common.config.provider.FileConfigProvider
listener.name.client.ssl.keystore.type=PKCS12
listener.name.client.ssl.keystore.location=/etc/kafka/tls/client-listener.p12
listener.name.client.ssl.keystore.password=${secrets:/run/secrets/kafka/broker-tls.properties:keystore.password}
listener.name.client.ssl.key.password=${secrets:/run/secrets/kafka/broker-tls.properties:key.password}
```

`listeners` controls where the broker binds; `advertised.listeners` controls the addresses clients learn and use. Give every advertised client hostname a matching certificate name and a route from the application network. A client can reach broker 1 to discover the cluster and still fail to write if the partition it needs is served by broker 2 at an unreachable address. A *partition* is one independently ordered part of a topic.

On `CLIENT`, `ssl.client.auth=none` means TLS does not ask for a client certificate. The server certificate still authenticates the broker, and SCRAM authenticates the client. The server’s JAAS setting names the login module for that listener and mechanism; application passwords do not belong in it. JAAS is the Java login configuration format Kafka uses here.

### Provision identities and grants

Run administrative commands from the operations host. Its `admin.properties` is a Kafka client configuration with `security.protocol=SSL`, a client certificate and key, and a *truststore*, which holds the certificates trusted when verifying the server. Use a protected input file for each SCRAM credential so the new password does not appear in the command line. For example, the secret manager renders `orders-scram.properties` with this structure, substituting a generated secret for the placeholder:

```properties
SCRAM-SHA-512=iterations=8192,password=REPLACE_WITH_GENERATED_SECRET
```

```bash
ADMIN_BOOTSTRAP=broker-1.internal.example.net:9093
ADMIN_CONFIG=/run/secrets/kafka/admin.properties

bin/kafka-configs.sh --bootstrap-server "$ADMIN_BOOTSTRAP" \
  --command-config "$ADMIN_CONFIG" --alter \
  --entity-type users --entity-name orders-api \
  --add-config-file /run/secrets/kafka/orders-scram.properties

bin/kafka-configs.sh --bootstrap-server "$ADMIN_BOOTSTRAP" \
  --command-config "$ADMIN_CONFIG" --alter \
  --entity-type users --entity-name fulfillment \
  --add-config-file /run/secrets/kafka/fulfillment-scram.properties

bin/kafka-topics.sh --bootstrap-server "$ADMIN_BOOTSTRAP" \
  --command-config "$ADMIN_CONFIG" --create \
  --topic orders.created --partitions 6 --replication-factor 3

bin/kafka-acls.sh --bootstrap-server "$ADMIN_BOOTSTRAP" \
  --command-config "$ADMIN_CONFIG" --add --allow-principal User:orders-api \
  --operation Write --topic orders.created --resource-pattern-type literal

bin/kafka-acls.sh --bootstrap-server "$ADMIN_BOOTSTRAP" \
  --command-config "$ADMIN_CONFIG" --add --allow-principal User:fulfillment \
  --operation Read --topic orders.created --resource-pattern-type literal

bin/kafka-acls.sh --bootstrap-server "$ADMIN_BOOTSTRAP" \
  --command-config "$ADMIN_CONFIG" --add --allow-principal User:fulfillment \
  --operation Read --group fulfillment-v1 --resource-pattern-type literal
```

Kafka’s default principal mapping turns the SCRAM username `orders-api` into `User:orders-api`. With the standard authorizer, an allowed topic `Write` or `Read` also permits `Describe` on that topic unless an applicable deny blocks `Describe`. `Describe` lets the client obtain topic metadata, such as which broker currently handles writes for a partition.

### Send from Spring Boot

Use `org.springframework.boot:spring-boot-starter-kafka` with Spring Boot 4.2.0 and Java 25. The addresses in `bootstrap-servers` are the initial discovery addresses, not an exhaustive routing table. `HTTPS` is the name of the hostname verification algorithm; it does not turn the Kafka protocol into HTTP. The bracketed keys preserve the Kafka client property names that Spring Boot passes through.

```yaml
spring:
  kafka:
    bootstrap-servers:
      - broker-1.kafka.example.net:9094
      - broker-2.kafka.example.net:9094
    properties:
      "[security.protocol]": SASL_SSL
      "[sasl.mechanism]": SCRAM-SHA-512
      "[ssl.truststore.type]": PKCS12
      "[ssl.truststore.location]": "${KAFKA_TRUSTSTORE_PATH}"
      "[ssl.truststore.password]": "${KAFKA_TRUSTSTORE_PASSWORD}"
      "[ssl.endpoint.identification.algorithm]": HTTPS # Verify advertised hostnames.
      "[sasl.jaas.config]": >-
        org.apache.kafka.common.security.scram.ScramLoginModule required
        username="${KAFKA_USERNAME}" password="${KAFKA_PASSWORD}";
    producer:
      acks: all
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.apache.kafka.common.serialization.StringSerializer
```

Supply the placeholders at deployment rather than checking values into `application.yml`. Generate a high-entropy password in an alphabet safe inside the quoted JAAS value, such as base64url, or escape it for the JAAS syntax. YAML quoting alone cannot protect a quote inserted later during placeholder resolution.

```java
package com.example.orders;

import java.util.concurrent.CompletableFuture;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.support.SendResult;
import org.springframework.stereotype.Service;

@Service
public class OrderPublisher {

    private final KafkaTemplate<String, String> kafka;

    public OrderPublisher(KafkaTemplate<String, String> kafka) {
        this.kafka = kafka;
    }

    public CompletableFuture<SendResult<String, String>> publish(String orderId) {
        return kafka.send("orders.created", orderId, "created"); // Use the granted topic.
    }
}
```

The application has an opt-in *smoke test*, a short end-to-end check against a staging cluster. The `publish-smoke` Spring profile enables it; ordinary startup does not publish a test order. The code waits for a broker acknowledgment rather than treating submission to the producer as success. If the wait times out, the test did not see an acknowledgment; that does not prove the broker failed to append the record.

```java
package com.example.orders;

import java.util.concurrent.TimeUnit;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Profile;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @Bean
    @Profile("publish-smoke")
    ApplicationRunner publishSmoke(OrderPublisher publisher) {
        return args -> {
            var result = publisher.publish("order-smoke-001").get(30, TimeUnit.SECONDS);
            var metadata = result.getRecordMetadata();
            System.out.printf("Acknowledged topic=%s partition=%d offset=%d%n",
                    metadata.topic(), metadata.partition(), metadata.offset());
        };
    }
}
```

**Key points**
- Keep application traffic off the controller listener and administrative credentials out of applications.
- Give every advertised client endpoint a reachable route and a matching certificate.
- Put credential material in protected deployment inputs, not source files or command arguments.

## Under the Hood

There are two timelines to understand. First, brokers load the state they need to judge requests. Later, a client opens a connection and sends requests that are checked against that state. The broker does not call the controller to validate the password or look up an ACL for every order.

```mermaid
sequenceDiagram
    participant A as App
    participant K as KafkaTemplate
    participant P as Producer
    participant M as Metadata broker IO
    participant B as Metadata broker API
    participant D as Metadata broker authorizer
    participant I as Leader broker IO
    participant L as Leader broker API
    participant Z as Leader broker authorizer
    participant R as ReplicaManager
    A->>K: Call send
    K->>P: Submit record
    P->>M: Establish TLS for the hostname dialed
    P->>M: Send SCRAM authentication messages
    M-->>P: Reply with SCRAM authentication messages
    P->>M: Request topic metadata
    M->>B: Queue Metadata request with principal
    B->>D: Check topic Describe
    D-->>B: Allow Describe
    B-->>M: Queue Metadata response with leader IDs and broker endpoints
    M-->>P: Send Metadata response
    Note over M,I: The metadata broker and partition leader may be the same broker
    opt No usable authenticated connection to the leader
        P->>I: Establish TLS for the leader hostname dialed
        P->>I: Send SCRAM authentication messages
        I-->>P: Reply with SCRAM authentication messages
    end
    P->>I: Send Produce request to the partition leader
    I->>L: Queue Produce request with principal
    L->>Z: Check topic Write
    Z-->>L: Allow Write
    L->>R: Submit authorized append
    R-->>L: Report successful append once acknowledgment conditions are met
    L-->>I: Queue Produce response
    I-->>P: Send Produce response
    P-->>K: Invoke producer callback with record metadata
    K-->>A: Complete Spring send future
```
1. **App** calls `KafkaTemplate.send`, which submits the record to the **Producer**. On a cold send, the application thread can wait for topic metadata before buffering the record.
2. In this example, the **Producer** opens a new connection to the metadata broker. It verifies the certificate chain and the hostname it dialed, which can be a bootstrap hostname rather than an advertised hostname.
3. The **Producer** and **Metadata broker IO** exchange SCRAM messages over TLS. On success, the broker associates `User:orders-api` with the connection.
4. The **Producer** requests topic metadata.
5. **Metadata broker IO** queues the request and its authenticated principal for **Metadata broker API**.
6. **Metadata broker API** asks its **Authorizer** whether the principal may `Describe` the topic.
7. The **Authorizer** allows `Describe` because the topic’s `Write` grant implies it and no applicable deny overrides it.
8. **Metadata broker API** returns the partition leader IDs and advertised broker endpoints through **Metadata broker IO**. The producer uses them to find the address of the selected partition’s leader.
9. The **Producer** sends a `Produce` request to the leader. It reuses a usable authenticated connection if one exists; otherwise it establishes TLS and authenticates to that broker first.
10. **Leader broker IO** queues the `Produce` request with the principal from the leader connection.
11. **Leader broker API** asks its **Authorizer** to check `Write` on `orders.created`. Permitting metadata discovery did not preapprove the append.
12. After authorization succeeds, **Leader broker API** submits the append to **ReplicaManager**.
13. Once the `acks=all` acknowledgment conditions are met, **Leader broker API** returns a successful `Produce` response through **Leader broker IO**.
14. The **Producer** invokes Spring Kafka’s callback, normally on the producer I/O thread. **KafkaTemplate** completes the future it returned to **App**. The diagram omits protocol-version negotiation, SASL mechanism negotiation, and the producer-ID exchange used for idempotent writes.

### What exists before the first send

The active controller persists ACL changes and SCRAM credentials as cluster metadata. A SCRAM credential in that metadata is a verifier: it contains a salt, an iteration count, and derived keys, not the original password. Brokers apply committed metadata changes to local state. Protect metadata logs and snapshots as sensitive material even though they do not contain the original SCRAM password.

`StandardAuthorizer` builds its initial ACL state from that metadata. The regular application listener waits for the initial authorization state to load. During operation, the authorizer uses an in-memory `AclCache` indexed by resource and by ACL ID. Requests use that local state, while metadata updates change it as brokers apply them. This keeps permission checks off the controller’s request path, at the cost of a propagation window after an operator changes a rule.

Administrative requests explain why the controller also needs the authorizer. When a broker forwards a request such as ACL creation, it sends an `Envelope` request carrying the original principal. The controller can check both the forwarding broker and the operator on whose behalf it acts. If you replace Kafka’s default principal builder, a builder used for KRaft forwarding must support `KafkaPrincipalSerde`, the interface for serializing and deserializing that identity.

### What runs on each thread

On the application thread, the `KafkaProducer` obtains the metadata it needs, serializes the record, and appends it to the `RecordAccumulator`, the producer’s in-memory batch buffer. Its background `Sender` uses `NetworkClient` to manage broker connections and send those batches. A future does not make the original call entirely nonblocking: missing metadata or a full producer buffer can make the calling thread wait, subject to `max.block.ms`.

For a new connection, Kafka’s `SslTransportLayer` drives Java’s `SSLEngine` to establish TLS. `SaslClientAuthenticator` and `SaslServerAuthenticator` manage the SASL exchange on the respective network paths. The server verifies the SCRAM proof against its local credential state. Subsequent requests on the connection use the authenticated `KafkaPrincipal`; they do not repeat SCRAM for each batch.

On the broker, a `SocketServer` network `Processor` reads the request and queues it through `RequestChannel` with a `RequestContext` that includes the principal. A `KafkaRequestHandler` takes the request from the queue and dispatches it to the API handler. This separation lets network threads keep serving sockets while request-handler threads do application-level work.

For a produce request, `KafkaApis` uses `AuthHelper` to ask the authorizer about the requested topic operation before handing authorized writes to `ReplicaManager`. `StandardAuthorizer.authorize` evaluates actions using the request context and the cached ACLs. Applicable denies take precedence over allows for the requested operation. With the fail-closed setting in this lesson, a missing grant does not turn into public access. The check is on the Kafka operation and resource, not on each order inside the batch.

### See It Yourself

From the staging application host, run the smoke profile with Java TLS handshake logging. Use it for a short diagnostic run, not as a standing production setting.

```bash
mvn spring-boot:run \
  -Dspring-boot.run.profiles=publish-smoke \
  -Dspring-boot.run.jvmArguments=-Djavax.net.debug=ssl:handshake
```

To watch authorization, set a breakpoint at `StandardAuthorizer.authorize` on a staging broker and inspect the request principal, action, and resource. If the broker that handles the topic metadata request differs from the partition leader that handles the produce request, look for the corresponding checks in those two broker processes. A rejected TLS handshake will not reach a topic authorization check.

**Key points**
- TLS and SCRAM establish a connection; authorization evaluates requests made on it.
- Kafka applies metadata changes locally so the controller is not in every request’s path.
- A send can wait on the application thread before the producer’s network thread completes it.

## Operate the Security Boundary

The worst time to discover a certificate or credential problem is during a restart. Long-lived connections can keep working while every new connection fails. A routine deployment then reconnects enough clients to turn a latent error into a service outage. Test a fresh connection from the application network to every advertised broker, not only a connection that has been open since yesterday.

```mermaid
flowchart TD
    C["Fresh connection test"] --> T["Verify TLS"]
    T -->|Fails| F["Check trust and hostname"]
    T -->|Passes| S["Verify SCRAM login"]
    S -->|Fails| K["Check identity and secret"]
    S -->|Passes| A["Verify resource permission"]
    A -->|Fails| G["Check effective ACLs"]
    A -->|Passes| P["Confirm expected operation"]
```
1. Start with a **Fresh connection test** so an already authenticated socket cannot hide a bad deployment.
2. **Verify TLS** first. If it fails, **Check trust and hostname** against the certificate the advertised broker actually presents. If it passes, move to **Verify SCRAM login**.
3. **Verify SCRAM login** with the expected mechanism and username. If it fails, **Check identity and secret** before editing permissions. If it passes, move to **Verify resource permission**.
4. **Verify resource permission** with the actual topic operation or group membership request. If it fails, **Check effective ACLs**, including patterns that cover the resource. If it passes, **Confirm expected operation** by observing the acknowledgment or the expected read.

### Fix a mismatch without removing the check

A broker might advertise `broker-2.kafka.example.net` while presenting a certificate issued only for `broker-2.internal.example.net`. Disabling hostname verification can appear to fix the deployment, but it removes the check that ties the server’s certificate to the address you intended to reach.

```yaml
spring:
  kafka:
    properties:
      "[ssl.endpoint.identification.algorithm]": "" # Wrong: skip hostname verification.
```

```yaml
spring:
  kafka:
    properties:
      "[ssl.endpoint.identification.algorithm]": HTTPS # Right: verify the broker hostname.
```

Keep verification enabled. Correct the advertised name or reissue the certificate with the right DNS name in its *Subject Alternative Name*, the certificate field that identifies the hostnames it covers. If a new certificate authority signs the replacement, deploy trust for both authorities before switching certificates. Remove the old trust after the switch is complete and fresh connections work. A changed file on disk is not proof that a running client has loaded it.

### Rotate credentials in two steps

Replacing a SCRAM password in place gives old and new instances no period where both passwords work for the same username and mechanism. Existing authenticated sockets can mask that problem until traffic moves or a connection drops. For a planned rotation, create `orders-api-next`, give it the same narrow grant, and deploy instances with the new identity in batches. Verify new sends and confirm that old instances have drained before retiring the old grant and credential.

```bash
bin/kafka-acls.sh --bootstrap-server "$ADMIN_BOOTSTRAP" \
  --command-config "$ADMIN_CONFIG" --remove --force \
  --allow-principal User:orders-api --operation Write \
  --topic orders.created --resource-pattern-type literal

bin/kafka-configs.sh --bootstrap-server "$ADMIN_BOOTSTRAP" \
  --command-config "$ADMIN_CONFIG" --alter \
  --entity-type users --entity-name orders-api \
  --delete-config SCRAM-SHA-512
```

Removing the grant blocks later requests once the broker applies the change, provided no other grant still allows the operation. Deleting the credential prevents new successful authentication after that change reaches the broker; it does not retroactively close all authenticated sockets. In a suspected compromise, check for broader grants and restrict network access if you need containment that does not wait for normal connection turnover.

### Keep reconnects from multiplying the incident

Reuse the Spring-managed producer rather than creating one for every order. Each fresh connection has a TLS handshake and a SCRAM exchange. If many instances reconnect at once, they spend CPU and network capacity establishing sessions while orders wait for metadata, buffer space, or a response. Application retries can make that burst larger. A repeatable certificate, login, or permission failure needs a configuration fix, not a faster retry loop.

Distinguish connection setup problems from authenticated rejections in your alerts. `SslAuthenticationException` points you toward TLS; `SaslAuthenticationException` points you toward login configuration or credential state. `TopicAuthorizationException` and `GroupAuthorizationException` point you toward permissions. A timeout alone does not identify a layer: a bad advertised route can time out without reaching TLS at all.

**Key points**
- Validate fresh connections, including connections to brokers that become leaders after a failover.
- Fix certificate names and trust rather than disabling hostname verification.
- Rotate with overlapping identities, then remove the old permission and credential.

## What Kafka Security Is NOT

```mermaid
flowchart LR
    K["Kafka security controls"] --> N["Network reachability"]
    K --> D["Stored data"]
    K --> R["Record visibility"]
```
1. **Kafka security controls** govern protected connections and authorized operations. They do not replace the separate controls represented by the three destinations.
2. **Network reachability** is decided by routing and network policy. Restrict who can open a socket even when the listener requires authentication.
3. **Stored data** persists outside the connection. Protect broker volumes, snapshots, and backups independently from traffic in transit.
4. **Record visibility** is not filtered by a topic ACL. A principal allowed to read a topic can receive the records available to it in that topic.

### Not a Network Perimeter

An ACL cannot stop unwanted clients from opening connections and consuming handshake capacity. Restrict the client listener to networks that need it, and keep internal and controller listeners on more restricted paths. Conversely, a private network is not a permission model. A diagnostic client on the same private subnet still should not be able to join `fulfillment-v1` without authorization.

### Not Encryption at Rest

TLS protects records while they travel between the endpoints of a TLS connection. It does not encrypt a broker’s log files or backups by virtue of being enabled. Use storage encryption and separate backup access controls for those assets. If the broker itself must not see a sensitive field, encrypt that field before producing it and plan how consumers obtain the decryption key. That choice also limits tools that need to inspect the field.

### Not Per-Record Authorization

A topic ACL cannot let one tenant read only records with `tenantId=42`. The broker authorizes topic access; it does not enforce your application’s interpretation of the payload. If readers must be isolated, put the records in separate authorized resources or make a service enforce the filter before returning records. Separate topics add partition and ACL management costs. A filtering service adds a component that must be operated and trusted.

**Key points**
- Network policy limits who can reach Kafka, not what authenticated clients may do.
- TLS and storage encryption protect data at different points.
- Use topic boundaries or an application boundary when readers must see different records.

## Putting It All Together

Treat the policy as a release artifact. For this application, the release includes the listener and certificate names, two service identities, and three literal grants. Verify it from staging with the same network path and configuration shape that production uses. Passing the tests from the operations host with operator credentials proves almost nothing about the Java service.

```mermaid
flowchart LR
    P["Declared policy"] --> C["Fresh client connection"]
    C --> A["Allowed operation test"]
    C --> D["Denied operation test"]
    A --> R["Release decision"]
    D --> R
```
1. Start with the **Declared policy**. Write down the principal, operation, and resource for each action the application needs.
2. Establish a **Fresh client connection** from the application network so routing, certificate trust, and login all participate in the test.
3. Run the **Allowed operation test**. Orders API must receive an acknowledgment on `orders.created`; Fulfillment must be able to read with `fulfillment-v1`.
4. Run the **Denied operation test** with the same application identity. Orders API must be rejected on a known, ungranted staging topic, not merely fail to connect.
5. Make the **Release decision** from both results. The expected operation must succeed and the prohibited operation must fail for the intended reason.

With the staging credential and trust inputs set, run the Java smoke profile. For the negative test, create `security.probe.denied` as an operator on staging, with no consumers and no write grant for the service. Use a Kafka-native `orders-api.properties` containing the same TLS and SCRAM settings as the Java client, without the `spring.kafka` prefix.

```bash
mvn spring-boot:run -Dspring-boot.run.profiles=publish-smoke

CLIENT_BOOTSTRAP=broker-1.kafka.example.net:9094
printf '%s\n' 'acl-probe' | bin/kafka-console-producer.sh \
  --bootstrap-server "$CLIENT_BOOTSTRAP" \
  --producer.config /run/secrets/kafka/orders-api.properties \
  --topic security.probe.denied
```

Inspect the producer error and the broker’s authorization decision; do not treat the console tool’s exit status as proof of denial. The client may be rejected during metadata discovery because it lacks `Describe`. To exercise `Write` specifically, grant only `Describe` on that staging probe topic, repeat the test, and verify the `Write` denial. On staging, also test that Fulfillment succeeds with `fulfillment-v1` but fails with an ungranted group. Do not run a diagnostic consumer in the live Fulfillment group: it can change group membership and take over work.

If a negative test unexpectedly succeeds, look beyond the literal ACL you just created. List every resource pattern that applies to the affected topic, then inspect the grants for the tested principal as well as any wildcard principal. Also confirm the service identity is not configured as a superuser, which would bypass normal ACL checks.

```bash
bin/kafka-acls.sh --bootstrap-server "$ADMIN_BOOTSTRAP" \
  --command-config "$ADMIN_CONFIG" --list \
  --topic security.probe.denied --resource-pattern-type match
```

Repeat the connection and permission tests when you change certificates, advertised addresses, credentials, or ACLs. The standard to hold is simple: a service can do its work from its own network with its own identity, and the broker rejects the first operation outside that boundary.

**Key points**
- Verify allowed and denied operations with the actual service principal.
- Use dedicated staging resources so a failed negative test cannot affect live work.
- Recheck the boundary after changes to certificates, credentials, routes, or grants.
