# DNS and Service Discovery

Checkout calls an inventory API to find out how many units of `SKU-42` are available. In the first deployment, checkout calls `http://10.244.2.17:8080`. That address belongs to one inventory Pod, a running instance of the application in Kubernetes. It works until a rollout replaces the Pod and its address changes.

The team creates a Service named `inventory` in the `retail` namespace. A namespace groups Kubernetes resources and scopes names such as `inventory`. A Service gives a group of backends a stable point of access. Instead of tracking individual inventory Pods, checkout now calls `http://inventory:8080`.

Then the team moves checkout into the `frontend` namespace. The same URL stops working because the short name `inventory` is looked up relative to the caller’s namespace. Checkout changes its URL to `http://inventory.retail.svc.cluster.local.:8080`, an absolute DNS name in a cluster whose DNS domain is `cluster.local`. The trailing dot tells the resolver not to append another domain.

The next rollout exposes a different problem: the name still resolves, but checkout cannot complete the request. That distinction is the point of this lesson. Finding an address, reaching a ready backend, and getting a valid HTTP response are three different outcomes.

**Kubernetes DNS-based service discovery lets a client turn a Service name into a network address without hard-coding the addresses of individual Pods.**

## Choose the Address Contract

Start by asking what checkout needs to know. If any healthy inventory replica can answer the same stock query, checkout needs one stable address for the API, not a list of replicas. Use an ordinary `ClusterIP` Service. Its cluster IP is a virtual address: it belongs to the Service, not to an inventory process. It stays the same as Pods come and go; deleting and recreating the Service can assign a different one.

A Service selector identifies backends by matching labels on Pods. For a selector-backed Service, Kubernetes represents its backends in EndpointSlices, objects that group endpoint addresses, ports, and conditions such as readiness. A ready endpoint is one Kubernetes considers eligible for normal Service traffic. Readiness is not a promise that the next request will succeed: the process can fail or start shutting down after its last readiness check.

A headless Service makes a different promise. Setting `clusterIP: None` means there is no Service virtual IP. For a selector-backed headless Service, DNS returns endpoint addresses instead. Use that when the caller has a reason to connect to individual endpoints. Do not choose it for checkout merely because inventory has several replicas: returning several addresses does not tell a Java HTTP client how to distribute requests, retry a failed connection, or retire a connection to a removed endpoint.

```mermaid
flowchart LR
    C["Checkout"] --> D["Inventory DNS lookup"]
    D -->|ClusterIP Service| V["Service IP"]
    D -->|Headless Service| E["Endpoint IPs"]
    V --> P["Inventory Pod"]
    E --> P
```

1. **Checkout** starts an **Inventory DNS lookup** because it has a name, not a destination address.
2. With a **ClusterIP Service**, the lookup returns the **Service IP**. A new connection to that address can be routed to an eligible **Inventory Pod**.
3. With a **Headless Service**, the lookup returns **Endpoint IPs**. Checkout connects directly to the **Inventory Pod** at the address it uses; there is no Service IP to select a backend for it.

For checkout running in `retail`, `inventory` is a reasonable URL host. For callers in another namespace, `inventory.retail` typically works with the Pod’s DNS search configuration, but it still relies on that configuration. An absolute name explicitly identifies the Service, namespace, and cluster domain. Make the domain part of deployment configuration rather than assuming every cluster uses `cluster.local`. A trailing dot also becomes part of the URL host as written; before using that form with TLS or host-based routing, check how the client and server handle the hostname. The examples here use plain HTTP inside the cluster.

A DNS lookup asks for records of a particular type. `A` records hold IPv4 addresses; `AAAA` records hold IPv6 addresses. An IPv4-only Service can have a valid `A` answer and no `AAAA` answer. Do not mistake the absence of a record for one address family for the absence of the Service.

**Key points**
- Use a `ClusterIP` Service when the caller needs an interchangeable backend.
- Use a headless Service when the caller needs endpoint addresses and can handle their churn.
- A short name depends on the caller’s DNS search configuration; an absolute name does not.

## Wire a Java Caller

Give the Service the label selector and port that callers will depend on. In this example an existing inventory Deployment has Pods labeled `app: inventory`, listens on port `8080`, and serves `GET /stock/{sku}`. The response is JSON such as `{"sku":"SKU-42","available":12}`. The Service does not create those Pods or implement that route.

Save this as `inventory-service.yaml`:

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: retail
---
apiVersion: v1
kind: Service
metadata:
  name: inventory
  namespace: retail
spec:
  type: ClusterIP
  selector:
    app: inventory
  ports:
    - name: http
      port: 8080
      targetPort: 8080
```

The first `8080` is the port checkout dials. The second is the port inventory must listen on inside its Pod. Giving them the same value keeps this example simple, but they need not match. Checkout never has to learn the backend port from DNS.

In checkout, include Spring Boot’s `spring-boot-starter-restclient`. Put the destination in `src/main/resources/application.yml`. The environment variable lets each deployment pick its own origin, the scheme, host, and port at the start of the URL.

```yaml
inventory:
  base-url: "${INVENTORY_BASE_URL:http://inventory.retail.svc.cluster.local.:8080}"
```

The wrong value is `http://10.244.2.17:8080`: it ties checkout to one replaceable Pod and bypasses the Service. The right value for this cluster is the Service URL. Configure the URL at deployment time even if the default matches your development cluster. That lets a local test point at a stub without rewriting production discovery logic.

```java
package com.example.checkout;

import java.net.http.HttpClient;
import java.time.Duration;
import java.util.Objects;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class InventoryClient {

    private final RestClient client;

    public InventoryClient(
            RestClient.Builder builder,
            @Value("${inventory.base-url}") String baseUrl) {
        HttpClient transport = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(500))
                .build();
        JdkClientHttpRequestFactory requests =
                new JdkClientHttpRequestFactory(transport);
        requests.setReadTimeout(Duration.ofSeconds(2));
        this.client = builder
                .requestFactory(requests)
                .baseUrl(baseUrl) // Use the Service name, not a Pod IP.
                .build();
    }

    public Stock stock(String sku) {
        return Objects.requireNonNull(
                client.get()
                        .uri("/stock/{sku}", sku)
                        .retrieve()
                        .body(Stock.class),
                "Inventory returned an empty response");
    }

    public record Stock(String sku, int available) {}
}
```

```mermaid
flowchart LR
    Y["application.yml"] --> B["InventoryClient constructor"]
    B --> R["Reusable RestClient"]
    O["Checkout code"] --> R
    R --> I["Inventory API"]
    I --> S["Stock"]
```

1. **application.yml** supplies the base URL to the **InventoryClient constructor**, so changing the destination does not require recompiling checkout.
2. The **InventoryClient constructor** builds a **Reusable RestClient** backed by one JDK HTTP client. Building it sets up configuration; it does not call inventory.
3. **Checkout code** uses the **Reusable RestClient** through `stock` for each item it needs to check.
4. The **Reusable RestClient** sends a request to the **Inventory API**, using the configured host and the SKU in the path.
5. The **Inventory API** returns a JSON response, which checkout reads as **Stock**. An error status or an empty body does not become a stock count of zero.

Apply the manifest and inspect what Kubernetes associated with the Service:

```bash
kubectl apply -f inventory-service.yaml
kubectl -n retail get service inventory
kubectl -n retail get endpointslices \
  -l kubernetes.io/service-name=inventory -o yaml
```

Read the EndpointSlices alongside the Service. The Service can exist and have an IP even if no Pods match the selector, the matching Pods are not ready, or there is not yet a usable endpoint. The timeouts in the Java example are illustrative, not universal defaults or a complete checkout deadline. A connect timeout limits the wait for a new connection; it is not a general limit on the entire stock operation, including work around the HTTP call.

**Key points**
- Configure the Service URL at deployment time; do not save a resolved Pod IP in application config.
- Reuse the HTTP client instead of creating one per request.
- Check the Service and its EndpointSlices separately: an address is not an available backend.

## Under the Hood

The Java call `client.get().uri("/stock/{sku}", sku)` describes a request. It does not send one. With `RestClient`, the terminal operation `.body(Stock.class)` drives the exchange. To understand what follows, separate work done before checkout sends traffic from work done for a particular request.

Before the request, Kubernetes stores the `Service` object and assigns it a cluster IP. The EndpointSlice controller watches for changes to Services and Pods and reconciles EndpointSlices for selector-backed Services. Reconciliation means comparing the desired state with what exists and updating objects when they differ. The resulting slices hold endpoint addresses, ports, and conditions. They are not generated afresh for each checkout request.

CoreDNS is the DNS server in this example. Its `kubernetes` plugin watches Kubernetes objects and uses local state to answer cluster name queries. It does not call the Kubernetes API server synchronously for each lookup. Independently, the component that implements Service routing watches Services and EndpointSlices and updates node networking. In a cluster using `kube-proxy` in iptables mode, that means programming kernel rules. Other implementations can route Services differently. DNS produces the address; the routing implementation decides where packets to that address go.

Before the Java process even starts, the kubelet prepares DNS configuration for its Pod. With the usual `ClusterFirst` DNS policy and no overrides, a Pod in `frontend` might see the following file. The nameserver address is an example, not a value to paste into a manifest.

```text
nameserver 10.96.0.10
search frontend.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

The nameserver is where the resolver sends questions. The search list contains suffixes it may append to a relative name. `ndots:5` normally makes the system resolver try search-list forms first for names with fewer than five dots. A short `inventory` lookup can therefore reach `inventory.frontend.svc.cluster.local` first; it does not search every namespace. Even `inventory.retail.svc.cluster.local` has only four dots. Adding a trailing dot makes the name absolute and avoids these search-list candidates. Actual queries depend on resolver behavior, address family, and caching.

Here is the cold path, with no reusable connection or cached address. The last two participants describe the network path, not Java method calls.

```mermaid
sequenceDiagram
    participant C as Checkout
    participant J as JDK client
    participant D as CoreDNS
    participant S as Service rules
    participant P as Inventory Pod
    C->>J: Send stock request
    J->>D: Resolve inventory name
    D-->>J: Return Service IP
    J->>S: Connect to Service IP
    S->>P: Route new connection
    J->>P: Send HTTP GET
    P-->>J: Return JSON response
    J-->>C: Return response to Spring
```

1. **Checkout** calls the Spring client. `JdkClientHttpRequestFactory` supplies the request implementation backed by the **JDK client**, which performs the exchange. This is a synchronous call from checkout’s perspective: the calling thread waits for a result.
2. With no suitable connection to reuse, the **JDK client** needs a destination address. Host resolution in the JDK uses `InetAddress` and its address cache. On the ordinary Linux system-resolver path, an uncached lookup uses the Pod’s resolver configuration; the diagram shows the resulting query to **CoreDNS**.
3. **CoreDNS** matches the name to the `inventory` Service in `retail` and returns the **Service IP** for the requested address family. For the ordinary Service in this example, the answer does not list inventory Pods and does not require a ready endpoint.
4. The **JDK client** opens a TCP connection to the **Service IP** and port `8080`. The packet encounters **Service rules**, the node networking state installed for that destination.
5. **Service rules** route the new connection to an eligible **Inventory Pod**. In the iptables example, destination network address translation rewrites the destination to the endpoint address and port. Connection tracking remembers that mapping for the connection so later packets use the same backend.
6. The **JDK client** sends the HTTP GET over the established connection to the **Inventory Pod**. The caller still addresses the request using the configured Service host.
7. The **Inventory Pod** returns a JSON response. The network applies the reverse translation on the reply path as required, so the **JDK client** sees the response as coming back on its Service connection.
8. The **JDK client** makes the response available to Spring in **Checkout**. Spring reads the body through an HTTP message converter and maps the JSON to `Stock`. The calling thread receives that value or an exception.

There are two shortcuts worth remembering. First, an `InetAddress` cache hit can avoid the DNS query when a new connection is needed. The JVM can cache both successful and failed lookups; its cache policy is separate from the DNS server’s record lifetime. Second, a reusable HTTP connection can skip both the lookup and the TCP handshake. A new HTTP request on that connection does not trigger a fresh backend selection. That is why changing a DNS record or adding replicas need not immediately change where an existing Java process sends its traffic.

### See It Yourself

Read the caller’s actual resolver configuration before testing a name from your laptop or another namespace. The following uses an existing checkout Pod and container images with `cat` available:

```bash
kubectl -n frontend exec "$CHECKOUT_POD" -- cat /etc/resolv.conf
```

Next, open a disposable shell in `frontend`. Set `DIAGNOSTICS_IMAGE` to an approved diagnostic image that includes `sh`, `dig`, and `curl`:

```bash
kubectl -n frontend run dns-check --rm -it --restart=Never \
  --image="$DIAGNOSTICS_IMAGE" --command -- sh
```

In that shell, compare search-based lookup with an absolute lookup. Query `AAAA` separately instead of treating a missing IPv6 answer as an IPv4 failure.

```bash
dig +search +showsearch inventory A
dig inventory.retail.svc.cluster.local. A
dig inventory.retail.svc.cluster.local. AAAA
curl --connect-timeout 1 --max-time 3 \
  http://inventory.retail.svc.cluster.local.:8080/stock/SKU-42
```

Compare the `A` answer with `kubectl -n retail get service inventory` in an IPv4 cluster. To see when Java itself enters name resolution, attach a debugger to a development instance and set a breakpoint on `java.net.InetAddress.getAllByName(String)`. Start with a fresh process and make one stock call, then repeat the call. A breakpoint hit is not proof a DNS packet went out: the JVM can answer from its cache. A disposable Pod also does not necessarily share checkout’s networking permissions or DNS overrides, so use its results as a comparison, not as proof of what checkout can reach.

**Key points**
- CoreDNS and Service routing keep separate state fed by Kubernetes watches.
- A Service IP lookup and backend selection are separate operations.
- A JVM cache hit can skip DNS; a reused connection can skip both DNS and backend selection.

## Diagnose Production Failures

Start with the exact observation, not the label “DNS is broken.” An unknown-host error, a connection failure, and an HTTP `503` narrow the investigation to different boundaries. Capture the host used by the failing caller, its namespace, the root exception or status, and which step timed out. Do not substitute a successful lookup of a different name from your workstation.

```mermaid
flowchart TD
    F["Stock call fails"] --> Q{"Name resolves?"}
    Q -->|No| D["Check caller DNS"]
    Q -->|Yes| T{"TCP connects?"}
    T -->|No| E["Check endpoints and path"]
    T -->|Yes| H["Check HTTP exchange"]
```

1. **Stock call fails** is the starting symptom. Ask **Name resolves?** using the same host and, as closely as possible, the same caller environment.
2. If the name does not resolve, **Check caller DNS**: confirm the namespace and cluster domain, then check whether the resolver returns a negative answer or fails to answer at all.
3. If the name resolves, ask **TCP connects?** Test the port the application actually uses. A DNS answer does not test a port.
4. If TCP does not connect, **Check endpoints and path**: inspect the Service port, endpoint readiness, and any traffic rules that can block the caller.
5. If TCP connects, **Check HTTP exchange**: inspect response status, response time, and the responding application or intermediary. DNS alone cannot explain an HTTP error response.

For a name problem, distinguish a negative answer such as `NXDOMAIN`, meaning the queried name does not exist in DNS, from a resolver timeout, meaning the caller did not receive an answer in time. Check the DNS name as seen by checkout, then the caller’s resolver settings. If DNS traffic is restricted, account for both UDP and TCP on the DNS path. Do not infer a block from one failed command alone; a separate debug Pod may be selected by different NetworkPolicies, rules that control which traffic selected Pods can send or receive.

For an address that resolves but does not connect, look at actual endpoints and conditions. A selector mismatch can leave no usable endpoints while the name continues to resolve. A `targetPort` mismatch can give you endpoint addresses and still send traffic to a port where nothing listens. A successful connection to one endpoint does not prove that every endpoint works.

```bash
kubectl -n retail get pods -l app=inventory -o wide
kubectl -n retail describe service inventory
kubectl -n retail get endpointslices \
  -l kubernetes.io/service-name=inventory -o yaml
kubectl -n frontend get networkpolicy
```

Under load, avoid turning one failure into several more. Search-list expansion can multiply DNS questions per cold lookup. A burst of new checkout processes can also discard the benefit of warm JVM address caches and established connections. If requests wait on unresolved names or slow connections, synchronous callers occupy request threads while they wait. Unbounded retries then increase the number of resolver queries, connections, or stock requests precisely when one of those paths is struggling.

The wrong response is to retry every failure or turn off all JVM DNS caching because an endpoint changed. The better first step is to use the Service address, reuse clients, and stop retries when the caller’s remaining deadline cannot accommodate another useful attempt. A misspelled name does not become valid after three tries. A transient connection failure may be worth a bounded retry for this read-only stock query, provided the retry fits the caller’s deadline. For headless Services, choose a cache policy in light of how often endpoints change and how much DNS traffic the cluster can absorb; shortening address caching does not close already-open connections.

During a rollout, watch for requests on existing connections to a backend that is shutting down. Removing the backend from normal selection affects new connections after routing updates propagate. It does not move established connections to another Pod. Graceful shutdown is how the server gives in-flight work a chance to finish; discovery cannot finish that work for it.

**Key points**
- Diagnose in order: name, connection, then HTTP exchange.
- Check EndpointSlices even when an ordinary Service name resolves correctly.
- Bound retries and account for existing connections during rollouts.

## What DNS and Service Discovery Is NOT

```mermaid
flowchart LR
    N["DNS reply containing an A or AAAA record"] --> A["Address found"]
    R["Service routing"] -->|New connection and eligible backend available| B["Backend selected"]
    H["Successful HTTP response with a valid stock body"] --> C["Stock read"]
```

1. A DNS reply containing an `A` or `AAAA` record provides an address. A reply with no address record does not, and neither outcome tests connectivity.
2. Service routing can select a backend for a new connection to a Service IP if an eligible backend is available.
3. A successful HTTP response with a valid stock body means checkout read the stock count. Neither DNS resolution nor a TCP connection proves that outcome.

### Not a Health Check

A normal Service’s DNS record describes the Service address, not the readiness of each Pod. You can successfully look up `inventory` before a single inventory Pod is ready. For a selector-backed headless Service, endpoint readiness normally affects the published addresses, but a published address still is not a live test of the stock API.

Be deliberate with `publishNotReadyAddresses`. This setting is useful when peers must discover each other before they can become ready, such as members establishing a cluster. It is the wrong workaround for ordinary checkout traffic failing to find ready inventory replicas. In this example, fix the selector, readiness reporting, or application failure instead of making unready endpoints discoverable.

### Not Per-Request Load Balancing

Returning multiple addresses for a headless Service is not the same as spreading HTTP requests evenly across them. The resolver can cache an answer, the client can use one address from it, and an existing connection can serve many requests. Even with a `ClusterIP` Service, selection at connection time can yield uneven request counts when some connections carry more traffic than others.

If your requirement is to distribute individual requests, evaluate a component or client strategy that actually makes a routing decision per request. Check connection reuse and the cost of additional connections before treating uneven replica utilization as a DNS problem. Disabling keep-alive solely to force new backend selection trades away connection reuse and increases connection setup work.

### Not an Authorization Boundary

Moving `inventory` to `retail` changes how it is named. It does not, by itself, prevent another namespace from resolving or calling it. The Service name is a locator, not a credential. Use network controls for which workloads can connect, and application authentication and authorization for who may read or change inventory. Renaming the Service or keeping its full name out of client documentation does not substitute for either control.

**Key points**
- A DNS answer is not proof that an API is healthy.
- Several addresses, or several backends, do not guarantee even request distribution.
- A namespace scopes names; it is not a substitute for access controls.

## Putting It All Together

Use the `ClusterIP` contract for checkout: one configured URL, interchangeable inventory backends, and no Pod addresses in source code. Then prove the behavior under a change the system actually faces. In a test cluster, roll the inventory Deployment while sending stock queries. Compare the Service address, endpoint membership, and request results. Those observations answer three different questions.

```mermaid
flowchart LR
    U["Inventory rollout"] --> E["EndpointSlice membership or conditions change"]
    E -->|Drives reconciliation| R["Installed Service routing state"]
    N["Inventory Service name"] -->|Resolves to| V["Same Service IP"]
    V -->|New connection uses| R
    R -->|Routes to one when available| P["Eligible Inventory Pod"]
```

1. An **Inventory rollout** creates replacement Pods and retires old ones. EndpointSlices record both changes in endpoint membership and changes in readiness and termination conditions.
2. The routing implementation watches EndpointSlices and updates the **Installed Service routing state** as backend eligibility changes.
3. The **Inventory Service name** continues to resolve to the **Same Service IP** because the Service was not replaced.
4. A new connection to the **Same Service IP** uses the installed routing state to reach an **Eligible Inventory Pod** when one is available. Checkout does not have to discover the Pod address itself.

If the inventory Deployment is named `inventory`, use these commands in your test cluster. Watch EndpointSlices in one terminal and start the rollout in another. While the rollout runs, send stock requests from checkout as well as making fresh connections from your diagnostic shell; a fresh `curl` process does not exercise the Java client’s existing connections.

```bash
kubectl -n retail get endpointslices \
  -l kubernetes.io/service-name=inventory --watch -o yaml
```

```bash
kubectl -n retail get service inventory
kubectl -n retail rollout restart deployment/inventory
kubectl -n retail rollout status deployment/inventory
kubectl -n retail get service inventory
```

Expect the Service IP to remain unchanged if the rollout only replaces Pods. Expect endpoint addresses and conditions to change as replacements come online. Do not assume every stock request will succeed just because the rollout completes. If failures occur, record whether the Java process failed to resolve the name, could not establish a connection, lost an existing connection, or received an HTTP error. That evidence tells you which part of the system to investigate.

This is the practical gain: replacing inventory Pods no longer requires a checkout configuration change. Checkout depends on the Service name and API contract, while Kubernetes maintains the changing mapping from Service to backends. You still need deadlines, readiness, and useful failure reporting. The stable name gives those mechanisms a predictable destination; it does not replace them.

**Key points**
- Keep the Service name stable while backend Pods change.
- During a rollout, observe the Service IP, EndpointSlices, and real client results.
- Verify both new connections and reused Java connections before calling the rollout safe.
