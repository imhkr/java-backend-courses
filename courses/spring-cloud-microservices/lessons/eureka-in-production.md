# Eureka in Production

At 10:02, you deploy a new version of `inventory-service`. The new process starts, but `order-service` still sends some requests to the old address. You open the Eureka dashboard, see the new instance marked `UP`, and wonder why orders are still failing.

Eureka is your service registry: it stores the addresses that applications publish under a service name. Each running copy of `inventory-service` is an *instance*. The dashboard shows what one registry server knows, not which addresses `order-service` currently has or whether it can reach them.

You add a second Eureka server so taking one down does not stop registration and discovery. During a network break, the two servers briefly disagree. Later, one inventory process crashes without announcing its departure. Its address stays visible longer than you expected.

The next rollout goes better. You stop advertising the old instance before shutting it down, watch for requests to stop arriving, and test that order calls give up promptly if they hit an unreachable address. You now have a way to tell a registry problem from a broken inventory endpoint.

**Production Eureka is a replicated service registry in which servers share instance records, applications discover addresses from local copies, and operations must account for those copies being temporarily out of date.**

## The Problem: One Name, Several Views

`order-service` wants to call `inventory-service` without keeping a list of inventory addresses in its configuration. Each inventory instance registers its address, port, and status with Eureka. A calling application downloads the registry and keeps a *cache*, a local copy it can consult without making a network request to Eureka for every order.

That design keeps registry traffic off the order request path. It also means that a successful registration is not a promise that every caller sees the new address. The accepting server has one view, its peers may have another, and each caller has the view from its last successful refresh.

A *peer* is another Eureka server configured to receive changes from this one. Run peers in separate *failure domains*, meaning that a single machine, network segment, or other shared dependency should not be able to take both down. Two Eureka processes on one machine are useful for a lab. They do not protect production from the loss of that machine.

```mermaid
flowchart LR
    I["Inventory instance"] -->|"Registers"| A["Eureka A"]
    A -->|"Shares the record"| B["Eureka B"]
    B -->|"Serves a registry fetch"| C["Order service cache"]
    C -->|"Supplies an address"| O["Order request"]
    O -->|"Calls directly"| I
```
1. **Inventory instance** registers with **Eureka A**, publishing its address and status under `inventory-service`.
2. **Eureka A** shares the record with **Eureka B** so callers using B can also discover the instance.
3. **Eureka B** serves a registry fetch that updates the **Order service cache**. That fetch may happen before or after the record reaches B.
4. **Order service cache** supplies a candidate address for an **Order request** without consulting either server on that request.
5. **Order request** calls **Inventory instance** directly. The request can fail even if the cached record says `UP`.

This is *eventual consistency*: after changes stop and communication recovers, the separate views can converge, but a write to one server does not wait for everyone to agree. That is a useful trade when keeping an existing caller working matters more than giving every caller the newest address immediately. It is the wrong trade if your design requires a registry update to act as an immediate, global traffic switch.

Separate two questions when you respond to an incident. **Can the applications exchange registry information?** Check registration, renewal, and fetch. **Can the caller use the advertised address?** Check the address from the caller's network and make a real request. A healthy registry does not rule out a broken data path, the network route that carries application requests.

**Key points**
- Eureka publishes addresses; application requests go directly to those addresses.
- Peer replication and client refresh are separate steps, so their views can disagree.
- Place peers in separate failure domains and test caller-to-service reachability independently.

## Configure Peers and Advertise Reachable Addresses

Start with two peers at stable, independently reachable names: `eureka-a.internal` and `eureka-b.internal`. Those names must resolve before Eureka is available. A registry server cannot depend on its own registry to find the peer it needs during startup.

Use the Spring Cloud `2026.0.0` dependency management for both server and client projects. Add `spring-cloud-starter-netflix-eureka-server` to the server project and `spring-cloud-starter-netflix-eureka-client` to each application that registers or discovers services. The server application enables Eureka explicitly:

```java
package com.example.registry;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.netflix.eureka.server.EnableEurekaServer;

@SpringBootApplication
@EnableEurekaServer
public class RegistryApplication {
    public static void main(String[] args) {
        SpringApplication.run(RegistryApplication.class, args);
    }
}
```

Use one server artifact for both peers. In each deployment, set `EUREKA_HOSTNAME` to that server's own name and `EUREKA_PEER_URL` to the *other* server's URL. For A, the peer URL is `http://eureka-b.internal:8761/eureka/`; for B, it is `http://eureka-a.internal:8761/eureka/`. The plain HTTP URLs here are for a private teaching lab. In production, protect peer and client traffic with TLS and authenticated access; do not expose the registry to the public internet.

```yaml
# Registry server application.yml
server:
  port: 8761

spring:
  application:
    name: discovery-server

eureka:
  instance:
    hostname: ${EUREKA_HOSTNAME}
  client:
    register-with-eureka: true
    fetch-registry: true
    service-url:
      defaultZone: ${EUREKA_PEER_URL} # Point to the other peer.
  server:
    enable-self-preservation: true
```

Keep `defaultZone` in camel case. It is the key in the service URL map. Do not copy the settings from a standalone server tutorial that disables registration and fetching: the example above is for cooperating peers, not an isolated registry.

Next, give each inventory instance a unique identity and an address reachable from `order-service`. The *instance ID* identifies one record within the application. The advertised hostname and port tell a caller where to connect. These are different jobs. Two instances can share a hostname if they use different ports, but two live instances must not publish the same ID under the same application name.

```yaml
# Wrong: inventory-service application.yml
server:
  port: 8081

spring:
  application:
    name: inventory-service

eureka:
  instance:
    hostname: localhost # Callers on other hosts reach themselves.
    instance-id: inventory-service # Both replicas write the same record.
  client:
    service-url:
      defaultZone: http://eureka-a.internal:8761/eureka/
```

That deployment can register successfully. Eureka does not have to reach the advertised endpoint to accept the record. From another machine, however, `localhost:8081` is not the inventory process. Reusing an instance ID can also cause one replica to replace the other's record or cause one replica's shutdown to remove the shared entry.

```yaml
# Right: inventory-service application.yml
server:
  port: 8081

spring:
  application:
    name: inventory-service

eureka:
  instance:
    hostname: ${INVENTORY_ADVERTISED_HOST}
    instance-id: ${INVENTORY_INSTANCE_ID} # Unique for each live replica.
  client:
    service-url:
      defaultZone: ${EUREKA_SERVER_URLS}
```

For example, set the hostname to `inventory-01.internal` and the ID to `inventory-01:8081:deploy-42` for one replica. Give the second replica a different identity. The hostname must resolve to the intended endpoint from the caller's network. If a deployment maps the listen port to a different external port, publish the caller-facing port; copying the local listen address is not enough.

Set `EUREKA_SERVER_URLS` to `http://eureka-a.internal:8761/eureka/,http://eureka-b.internal:8761/eureka/` for both inventory and order deployments. A list gives the client another endpoint to try when one fails. It does not make the application send every operation to both peers, and it does not make their responses identical.

```mermaid
flowchart LR
    I["Inventory instance"] -->|"Registers with one peer"| A["Eureka A"]
    I -->|"Can try another peer"| B["Eureka B"]
    A -->|"Replicates changes"| B
    B -->|"Replicates changes"| A
    O["Order service"] -->|"Fetches from an available peer"| A
    O -->|"Can use another peer"| B
```
1. **Inventory instance** sends a registration to **Eureka A** in this example.
2. **Inventory instance** can try **Eureka B** if its request to A fails. The second URL provides an alternative server, not a second required write.
3. **Eureka A** replicates changes it accepts locally to **Eureka B**.
4. **Eureka B** does the reverse for changes it accepts locally, so A is not a designated primary.
5. **Order service** can fetch its registry view from **Eureka A**.
6. **Order service** can also use **Eureka B**. The view it receives can differ if replication has not caught up.

If you use these registry addresses in an availability test, stop one peer and leave the other running. Verify that a new inventory instance can register and a newly started caller can discover it. Testing only existing callers can hide a failure because they may be serving from an already populated cache.

**Key points**
- Configure an independently reachable name for each Eureka peer.
- List more than one peer for application clients, but expect each peer to have its own view.
- Give each replica a unique ID and advertise a hostname and port reachable from the caller.

## Under the Hood

Start with the settings you wrote in `application.yml`. During application startup, Spring Cloud loads the Eureka instance and client settings. `EurekaInstanceConfigBean` supplies values such as the application name and advertised hostname; `EurekaClientConfigBean` supplies client settings such as the service URLs. The application constructs an `InstanceInfo` record for its own instance. That record is data: it does not itself open a connection or check that a caller can use the endpoint.

The Netflix `DiscoveryClient` manages the Eureka protocol in the application. When registry fetching is enabled, it attempts an initial fetch and maintains an `Applications` view of the registry in memory. It sets up background work for later fetches and, for a registering application, for *renewals*. A renewal is a periodic request that tells the server the instance still wants to keep its registration. Spring Cloud's `EurekaServiceRegistry` participates in bringing the application instance into service by updating its advertised status through `ApplicationInfoManager`. A status change can trigger publication without waiting for the next ordinary renewal.

On the server, the Eureka HTTP API dispatches a registration to `ApplicationResource.addInstance`. That resource hands the `InstanceInfo` to the registry. `PeerAwareInstanceRegistryImpl` applies the change locally and schedules replication to configured peers. The server stores records by application and instance ID, with a *lease* for each registered instance. A lease holds the registration and its timing information, which the server uses to decide whether an instance has gone too long without renewal. The local mutation and the replication do not form a single transaction across peers.

```mermaid
sequenceDiagram
    participant I as Inventory Eureka client
    participant A as Eureka A
    participant B as Eureka B
    participant F as Order registry refresh task
    participant C as Order local registry cache
    participant O as Order request
    participant H as Inventory HTTP endpoint
    par Inventory registry traffic
        I->>A: POST registration
        A->>A: Store lease and instance
        A->>A: Queue peer replication
        par Response and later renewals
            A-->>I: HTTP 204 No Content
            I->>A: PUT renewal
            A->>A: Refresh lease timing
            A-)B: Replicate renewal asynchronously
        and Peer registration delivery
            A-)B: Deliver queued registration
            B->>B: Store replicated record and lease
        end
    and Registry refresh
        F->>B: GET registry data
        B-->>F: Return full registry or delta
        F->>C: Update local view
    and Application request
        O->>C: Read candidate addresses locally
        O->>H: Call selected inventory address
    end
```
1. **Inventory Eureka client** sends a registration to **Eureka A** with the instance's address, identity, and current status.
2. **Eureka A** stores the instance and its lease in the local registry.
3. **Eureka A** queues peer replication before returning HTTP 204. It does not wait for peer delivery.
4. The queued registration is sent asynchronously to **Eureka B**. Delivery can happen before or after the client receives the acknowledgment.
5. **Eureka B** stores the replicated record and lease. The replication marker prevents B from forwarding the same operation back to A.
6. **Inventory Eureka client** periodically sends a renewal, to **Eureka A** in this example.
7. **Eureka A** refreshes the lease timing. This records registry contact, not a successful inventory request.
8. **Eureka A** queues replication of the renewal so B can maintain its copy of the lease.
9. **Order registry refresh task** asks **Eureka B** for registry data independently of registration, renewal, and order requests.
10. **Eureka B** returns a full registry snapshot or a delta in this successful fetch.
11. **Order registry refresh task** updates the **Order local registry cache**.
12. **Order request** uses candidate addresses from the local cache without waiting for the refresh task.
13. **Order request** calls the selected **Inventory HTTP endpoint**, not the inventory process's Eureka client.

In a running application, renewal and registry refresh are separately scheduled tasks. A client typically renews its registration every 30 seconds. The default client registry fetch interval is also 30 seconds, but neither task is synchronized with the other or with a deployment. The server handles HTTP operations on request threads; peer replication and periodic eviction happen separately. *Eviction* is removal of a record whose lease has expired. That separation is why a request thread can read an old address while the next client fetch or server cleanup is still pending.

The caller's `DiscoveryClient` does not need to download the entire registry on every refresh. It can request a *delta*, the server's recent changes, and apply them to its local view. If the client detects that its merged view does not reconcile with the server, it can fetch the full registry. On the server, `ResponseCacheImpl` caches serialized registry responses so repeated fetches do not have to encode the same records every time. As a result, a peer can already hold a record in its live registry while a fetched response still reflects an older view.

The lease expiry setting defaults to 90 seconds, but do not turn it into a promise that a killed instance disappears after 90 seconds. For a normally renewed lease, Eureka's lease bookkeeping makes the effective expiry roughly twice the configured duration. Periodic eviction, replication, and later registry fetches can delay disappearance from a caller's view further. Self-preservation can defer eviction altogether while the server believes renewal traffic has fallen too low. Explicit cancellation on a graceful shutdown is a different path: it asks the server to remove the record without waiting for lease expiry.

### See It Yourself

In a lab, set breakpoints in `ApplicationResource.addInstance`, `InstanceResource.renewLease`, and `DiscoveryClient.fetchRegistry`. Watch the first two on the server and the fetch on the calling application. The registration request should reach the server independently of the caller's fetch. If you pause a process under a debugger, don't use that run to measure timing: the pause can itself interrupt renewals and refreshes.

In a separate run without breakpoints, query each peer's HTTP API. The sample uses the registered application name `INVENTORY-SERVICE` as exposed by Eureka. Inspect the instance ID, hostname, port, and status on both peers, then compare them with the address selected by a real order request.

```bash
for peer in eureka-a.internal eureka-b.internal; do
  printf '\n%s\n' "$peer"
  curl --silent --show-error --include --max-time 3 \
    --header 'Accept: application/json' \
    "http://${peer}:8761/eureka/apps/INVENTORY-SERVICE"
done
```

This command shows the view each peer serves over HTTP, not a direct read of its in-memory lease map and not the order application's cache. Compare observations taken over time before concluding that replication is broken.

**Key points**
- Registration updates a server's local lease registry; replication and client refresh follow separately.
- Renewal keeps a lease alive; discovery refresh updates the caller's local addresses.
- A configured 90-second lease is not a 90-second bound on stale addresses.

## Operate for Stale Addresses and Network Breaks

A *network partition* occurs when parts of the system are running but cannot communicate with each other. Suppose Eureka A stops hearing from many inventory instances while those instances keep serving orders on the other side of the break. If A evicts them all, callers that can still reach inventory may lose usable addresses. If A retains them, callers that cannot reach inventory may keep trying bad addresses. The registry does not have enough information to make the right decision for every caller.

Eureka's *self-preservation* is a server-side policy enabled by default. With it enabled, expiry-based eviction can run only if the renewal threshold is positive and the observed renewal count is strictly above it. This favors keeping records during widespread renewal loss rather than deleting many potentially healthy instances. It does not prove that retained instances are alive or prevent an explicit cancellation that reaches the server.

```mermaid
flowchart TD
    M["Peer checks renewals with self-preservation enabled"] --> Q["Positive threshold and renewals strictly above it?"]
    Q -->|"Yes"| E["Normal expiry checks run"]
    Q -->|"No"| S["Self-preservation suppresses eviction"]
    S --> C["Caller may still have a stale address"]
    E --> C
    C --> T["Bound the application call"]
```
1. The peer compares its observed renewal count with its renewal threshold.
2. With self-preservation enabled, the threshold must be positive and the count must strictly exceed it for expiry-based eviction to proceed.
3. On **Yes**, expired records are eligible for removal when eviction runs; a missed heartbeat does not immediately delete a record.
4. On **No**, expiry-based eviction is suppressed. Explicit cancellation remains a separate operation.
5. Both paths can lead to **Caller may still have a stale address**. The server can retain a stale record, or the caller can keep an older copy after server eviction.
6. **Bound the application call** so choosing an unavailable address does not leave an order request waiting indefinitely on that endpoint.

### Keep Self-Preservation On

Do not respond to a stale entry by disabling self-preservation across production. That trades a stale-address incident for the possibility of mass eviction during a network incident. First establish whether renewals fell because processes died, network routes broke, or clients stopped getting time to run. Compare the two peers and inspect both renewal traffic and actual application requests.

Watch what users experience as well as what Eureka reports. Track downstream connection failures and request latency by service and, where the labels stay manageable, by destination. Watch registration counts, renewal shortfalls, peer communication failures, and successful client refreshes. A healthy-looking count does not mean every endpoint is working; a brief mismatch during a rollout is not necessarily an incident. Alert on sustained disagreement or on discovery symptoms that coincide with failed application calls.

### Drain Before You Stop

*Draining* means withdrawing an instance from new traffic while allowing work already accepted to finish. For a planned deployment, mark the old instance `OUT_OF_SERVICE` while its process still listens, allow the change to propagate, and watch requests to that instance fall. Then stop it gracefully, allowing its Eureka client to attempt cancellation. If the process is killed, it cannot send that cancellation; removal then depends on lease handling.

In a lab, you can send the status update to one peer and let peer replication carry it. Use the exact instance ID from the registry, not merely the service name. The ID below matches one of the example deployments.

```bash
curl --fail --show-error --silent --max-time 3 --request PUT \
  'http://eureka-a.internal:8761/eureka/apps/INVENTORY-SERVICE/inventory-01:8081:deploy-42/status?value=OUT_OF_SERVICE'
```

A successful status update tells you the receiving peer accepted the change. A caller with an older cached `UP` record can still hit the instance. Do not choose a shutdown delay by counting a single fetch interval. Use observations from both registry peers and the retiring instance, and define what your rollout should do if traffic does not fall before its deadline.

### Put Deadlines on Real Calls

A *connect timeout* limits how long the client waits to establish a new connection. With Java 25's `HttpClient`, the *request timeout* bounds the wait for response headers, not the time to consume the response body. Even `BodyHandlers.discarding()` can wait for a body that stalls. To enforce a deadline through body consumption, apply a separate deadline that cancels the outstanding exchange. The following helper takes an already selected inventory address; it keeps HTTP failure handling separate from selecting an instance. The two timeout values are examples for a lab, not universal production settings.

```java
package com.example.orders;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

public final class InventoryRequestFactory {
    private final HttpClient client;

    public InventoryRequestFactory() {
        this.client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(300)) // Limit new connections.
                .build();
    }

    public HttpResponse<Void> checkStock(URI stockEndpoint)
            throws java.io.IOException, InterruptedException {
        HttpRequest request = HttpRequest.newBuilder(stockEndpoint)
                .timeout(Duration.ofMillis(800)) // Bound the wait for a response.
                .GET()
                .build();
        return client.send(request, HttpResponse.BodyHandlers.discarding());
    }
}
```

Reuse the helper instead of creating a new `HttpClient` for every request. Let the caller decide what a non-success status or timeout means for an order. An application deadline must also account for work outside this HTTP call, including any retries. Retrying every failure can consume the remaining deadline and increase traffic just when fewer inventory replicas are available. Test what happens when the address accepts a connection but does not respond, not just when no process is listening.

**Key points**
- Self-preservation favors keeping records over evicting a large part of the registry.
- Withdraw a planned replacement before shutdown and observe actual traffic during the drain.
- Give calls their own deadlines; lease timing does not bound request latency.

## What Eureka Is NOT

```mermaid
flowchart TD
    E["Eureka instance record"] --> A["Address, status, and identity"]
    E -->|"Does not prove"| R["Inventory is ready for orders"]
    E -->|"Does not carry"| H["Order HTTP requests"]
    E -->|"Does not imply"| G["All views agree now"]
```
1. **Eureka instance record** contains **Address, status, and identity**, which give callers the information they need to find an instance.
2. **Inventory is ready for orders** is a separate claim. A process can renew its lease while its database or request workers are unable to serve orders.
3. **Order HTTP requests** do not travel through Eureka. The caller connects to the selected endpoint.
4. **All views agree now** is not implied by a successful registry write. Other peers and client caches may still have earlier information.

### Not a Readiness Probe

*Readiness* means an application can accept its intended traffic now. A renewal only says the Eureka client could contact a registry server. For example, inventory can keep renewing while its database connection pool has no connections available for new work. Plan how readiness affects the status you publish, and measure the server's ability to answer real requests. Do not treat `UP` as the result of an end-to-end order check.

### Not a Proxy or Traffic Manager

A *proxy* accepts a request and forwards it to another endpoint. Eureka does not stand on that path. Publishing a hostname cannot fix network rules, name resolution, TLS trust, or the endpoint's ability to serve requests. If registry lookups succeed but order calls fail, test the advertised endpoint from the order application's network. Restarting both registry servers does not repair a route between those two applications.

### Not an Immediately Consistent Control Plane

A *control plane* distributes information used to make operational decisions. Eureka serves that role for discovery, but does not require peers and callers to agree before acknowledging a write. Do not use removal from Eureka as an emergency access revocation. Callers may still have the endpoint or an open connection. Enforce revocation at the endpoint or at a network boundary that can actually deny traffic.

**Key points**
- `UP` is an advertised status, not proof that an operation can succeed.
- Eureka supplies addresses; it neither proxies nor authorizes application requests.
- Registry changes are not an immediate traffic or security control.

## Putting It All Together

Set a practical acceptance test for the order platform: a discovery peer can disappear without stopping an already running caller, a fresh caller can discover inventory through the surviving peer, and an unreachable inventory address cannot consume the entire order request budget. Those are three different observations. A green Eureka dashboard does not establish any of them by itself.

Use independently placed peers, publish addresses that the caller can actually reach, and keep self-preservation enabled. Then exercise steady-state discovery, a peer outage, a graceful replacement, and a crash in the lab. Record what the peers serve, what addresses the callers select, and what the users experience. Those three views let you explain a behavior instead of just waiting for it to go away.

```mermaid
flowchart LR
    S["Start both peers"] --> V["Verify registration and reachability"]
    V --> P["Stop one peer"]
    P --> N["Test new registration and fresh discovery"]
    N --> D["Drain one inventory replica"]
    D --> K["Kill a test replica"]
    K --> R["Observe calls and registry recovery"]
```
1. **Start both peers** with distinct names and reciprocal peer URLs, then start two inventory instances and one order instance.
2. **Verify registration and reachability** by comparing both registry views, then calling each advertised inventory address from the order application's network.
3. **Stop one peer** and keep making order calls from the running caller. Its populated cache should remain useful while the addresses are still valid.
4. **Test new registration and fresh discovery** while the stopped peer remains down. Confirm the surviving peer serves a newly registered test instance, then verify a fresh caller discovers that instance through the surviving peer.
5. **Drain one inventory replica** by withdrawing it from discovery and watching its incoming requests before stopping it. Compare the status change on the live peer with when callers actually stop selecting the replica.
6. **Kill a test replica** without graceful shutdown. Keep another healthy replica serving and observe that the killed replica can remain visible. Do not require a fixed removal time.
7. **Observe calls and registry recovery** by checking that attempts to dead addresses fail within the call budget, then restoring the peer and watching registration and discovery views converge.

Do not tune renewal and eviction settings just to make this lab finish sooner. First fix wrong advertised addresses, duplicate IDs, one-peer client configuration, or calls without deadlines. If the business needs every consumer to stop using an endpoint immediately, use enforcement on the request path rather than trying to shrink Eureka's propagation time into a guarantee.

**Key points**
- Test an existing caller and a fresh caller during a peer outage.
- Exercise graceful withdrawal and abrupt loss; they remove records by different paths.
- Judge success by working application calls and bounded failures, not dashboard color.
