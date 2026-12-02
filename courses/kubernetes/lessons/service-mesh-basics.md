# Service Mesh Basics

The `checkout` application calls `inventory` over HTTP to reserve stock. On a quiet Tuesday, the call takes 40 milliseconds. During a release, the caller waits 800 milliseconds, gives up, and tries again. The first request had already committed its reservation. The second reserves the same stock again. The timeout told `checkout` when it stopped waiting, not what `inventory` had done.

The team has a second problem. `inventory` knows which network address sent the request, but it needs to know which workload sent it. A workload is a running application with an assigned identity. A Pod address changes when Kubernetes replaces the Pod. An address alone is a poor basis for deciding whether the caller may reserve stock.

The team adds Istio in sidecar mode. A sidecar is a container that runs alongside the application in the same Pod. Istio puts an Envoy network proxy in each of the two Pods. The proxies authenticate each other with certificates, and the receiving proxy checks whether the caller may use the requested route. The Java applications still use ordinary HTTP and the same Kubernetes Service name.

After the change, operators can distinguish a denied caller from a slow inventory handler without opening the Java code. They can also bound the time a proxy waits for a response. They still have to fix duplicate reservations in the application, and each Pod now has another process to size, observe, and keep healthy.

**A service mesh is a system that configures network proxies to govern and observe communication between workloads without requiring each application to implement the same network controls.**

## Start With One Call

A Kubernetes Service gives a set of Pods a stable name and address. `inventory.shop.svc.cluster.local` names the `inventory` Service in the `shop` namespace on a cluster with the `cluster.local` DNS suffix. The Service makes the backend discoverable even as Pods come and go. It does not, by itself, authenticate a caller as `checkout` or distinguish `GET /stock/SKU-42` from `POST /reservations`.

A mesh separates the **control plane**, which computes and distributes proxy configuration, from the **data plane**, which carries requests. In this Istio deployment, `istiod` is the control plane and the Envoy sidecars form the data plane. `istiod` watches Kubernetes and mesh resources. It does not receive a copy of every stock lookup or decide where each individual request goes.

```mermaid
flowchart LR
    C["istiod"] --> X["Checkout Envoy"]
    C --> Y["Inventory Envoy"]
    A["Checkout Java"] --> X
    X --> Y
    Y --> B["Inventory Java"]
```
1. `istiod` sends `Checkout Envoy` the routing and backend information it needs to send the request.
2. `istiod` sends `Inventory Envoy` the inbound configuration it needs to authenticate and authorize requests.
3. `Checkout Java` makes an HTTP request to the Service name. Pod network rules redirect the connection to `Checkout Envoy`.
4. `Checkout Envoy` selects an inventory endpoint and sends the request to `Inventory Envoy` over mutual TLS. Mutual TLS, or mTLS, means both peers present certificates and verify each other.
5. `Inventory Envoy` checks the request against its authorization rules and forwards it to `Inventory Java` only if it is allowed.

The design puts these controls at the network boundary rather than in a shared Java library. That matters when a caller is written in another language or when an operator needs to change a rule without releasing an application. It also sets a limit on what the mesh can know. A proxy can identify a `POST` to `/reservations`. It cannot tell whether a database transaction committed before the response was lost.

Start with a dependency that has a real identity or policy problem. If two services already meet their security and reliability requirements, adding two proxies just to get another latency chart is hard to justify. You can also run Istio in other deployment modes. The traffic path, capture rules, and diagnostic commands in this lesson are specifically for sidecars.

**Key points**
- A Service provides a stable destination; a mesh can add workload identity and request policy.
- `istiod` configures the proxies; Envoy carries the requests.
- Network policy cannot infer the outcome of a business operation.

## Mesh a Java Request

Use an Istio installation that supports your cluster's Kubernetes version. This example assumes sidecar injection is available through the default `istio-injection` namespace label, the cluster DNS suffix is `cluster.local`, and the default Istio trust domain is also `cluster.local`. The DNS suffix and trust domain are separate settings: one names network destinations, while the other names authenticated identities. If your installation uses revision-based injection, use the installation's `istio.io/rev` label instead of the default label shown here.

The two Spring Boot applications need `spring-boot-starter-webmvc`. Add `spring-boot-starter-restclient` to `checkout`. The inventory application exposes a stock lookup; the checkout application calls it through Spring's `RestClient`, a synchronous HTTP client. A synchronous call keeps the calling thread waiting for the response.

Put this entry point and controller in `InventoryApplication.java`:

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class InventoryApplication {
    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}

@RestController
class StockController {
    @GetMapping("/stock/{sku}")
    public Stock getStock(@PathVariable("sku") String sku) {
        return new Stock(sku, 12);
    }

    public record Stock(String sku, int available) {}
}
```

The fixed quantity makes it clear what the experiment measures: the network path, not a database query. In `CheckoutApplication.java`, give the client its own time limits. The connect timeout bounds the TCP connection attempt made by this client. With sidecar capture, that connection can succeed even while Envoy has trouble opening the upstream connection. The read timeout bounds a blocking read, not the full duration of a response that keeps sending data.

```java
package com.example.checkout;

import java.net.URI;
import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;

@SpringBootApplication
public class CheckoutApplication {
    public static void main(String[] args) {
        SpringApplication.run(CheckoutApplication.class, args);
    }
}

@RestController
class CheckoutStockController {
    private final RestClient inventory;

    CheckoutStockController(
            RestClient.Builder builder,
            @Value("${inventory.base-url}") URI inventoryBaseUrl) {
        var requests = new SimpleClientHttpRequestFactory();
        requests.setConnectTimeout(Duration.ofMillis(250));
        requests.setReadTimeout(Duration.ofMillis(750)); // Leave time for the proxy to report its timeout.
        this.inventory = builder
                .baseUrl(inventoryBaseUrl.toString())
                .requestFactory(requests)
                .build();
    }

    @GetMapping("/checkout/stock/{sku}")
    public Stock getStock(@PathVariable("sku") String sku) {
        return inventory.get()
                .uri("/stock/{sku}", sku)
                .retrieve()
                .body(Stock.class);
    }

    public record Stock(String sku, int available) {}
}
```

In checkout's `application.yml`, point to the Service rather than an individual Pod:

```yaml
inventory:
  base-url: http://inventory.shop.svc.cluster.local:8080
```

Use two Deployments, one for each built Java image. In `workloads.yaml`, replace the example image references with images your cluster can pull. Each Deployment sets `serviceAccountName`: a Kubernetes ServiceAccount gives the Pod an identity that Istio can bind to its workload certificate. The inventory Service names the port `http` to make clear that the proxy should interpret the traffic as HTTP, not just relay opaque TCP bytes.

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: checkout
  namespace: shop
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: inventory
  namespace: shop
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: checkout
  namespace: shop
spec:
  replicas: 1
  selector:
    matchLabels:
      app: checkout
  template:
    metadata:
      labels:
        app: checkout
    spec:
      serviceAccountName: checkout
      containers:
        - name: checkout
          image: registry.example.com/shop/checkout:1.0.0
          ports:
            - name: http
              containerPort: 8080
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: inventory
  namespace: shop
spec:
  replicas: 1
  selector:
    matchLabels:
      app: inventory
  template:
    metadata:
      labels:
        app: inventory
    spec:
      serviceAccountName: inventory
      containers:
        - name: inventory
          image: registry.example.com/shop/inventory:1.0.0
          ports:
            - name: http
              containerPort: 8080
---
apiVersion: v1
kind: Service
metadata:
  name: inventory
  namespace: shop
spec:
  selector:
    app: inventory
  ports:
    - name: http
      port: 8080
      targetPort: http
```

Save the transport, authorization, and routing rules in `mesh.yaml`. `PeerAuthentication` requires mTLS on captured inbound traffic to inventory. `AuthorizationPolicy` then allows only the authenticated checkout identity to make stock lookups. `VirtualService` is Istio's routing resource; this one sets a 500-millisecond response timeout on the matching outbound route. The wildcard in `/stock/*` is a prefix match. It does not mean a match for any HTTP method.

```yaml
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: inventory
  namespace: shop
spec:
  selector:
    matchLabels:
      app: inventory
  mtls:
    mode: STRICT
---
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: inventory-stock
  namespace: shop
spec:
  selector:
    matchLabels:
      app: inventory
  action: ALLOW
  rules:
    - from:
        - source:
            principals:
              - cluster.local/ns/shop/sa/checkout
      to:
        - operation:
            methods:
              - GET
            paths:
              - /stock/*
---
apiVersion: networking.istio.io/v1
kind: VirtualService
metadata:
  name: inventory
  namespace: shop
spec:
  hosts:
    - inventory.shop.svc.cluster.local
  http:
    - match:
        - uri:
            prefix: /stock/
      timeout: 500ms # Bounds the proxy's wait; the client can time out first.
      route:
        - destination:
            host: inventory.shop.svc.cluster.local
            port:
              number: 8080
```

In a fresh lab namespace, apply the policy before creating the workloads so their first proxy configurations can include it. The namespace label affects new Pods, not Pods that already exist. Injection happens when the Kubernetes API admits a Pod: the Istio webhook changes its specification before the Pod is stored and scheduled.

```bash
kubectl create namespace shop
kubectl label namespace shop istio-injection=enabled
kubectl apply -f mesh.yaml
kubectl apply -f workloads.yaml
kubectl rollout status -n shop deployment/checkout
kubectl rollout status -n shop deployment/inventory
kubectl port-forward -n shop deployment/checkout 18080:8080
```

In a second terminal, call checkout. Port forwarding is a convenient way to reach the Java entry point for this exercise; the hop to inspect is the outbound call from checkout to inventory.

```bash
curl --fail-with-body http://localhost:18080/checkout/stock/SKU-42
```

```mermaid
flowchart TD
    A["Checkout GET"] -->|"500 ms response budget after complete request receipt"| C["Open or reuse upstream mTLS connection"]
    C -->|"New handshake fails"| D["No HTTP request reaches inventory"]
    C -->|"New handshake succeeds or connection is reused"| E["Inventory allow rule"]
    E -->|"Rule matches"| F["Stock response"]
    E -->|"No rule matches"| G["HTTP 403"]
```
1. `Checkout GET` is the application's request to `/stock/SKU-42`. The `500 ms` route timer starts once the checkout proxy has received the complete request. It bounds the wait for the complete upstream response while forwarding proceeds.
2. The checkout proxy opens a new mTLS connection or reuses an already authenticated one. The proxies verify peer certificates when establishing a new connection.
3. If a new handshake fails, no HTTP request reaches the inventory handler on that connection. A client may see an upstream error rather than an HTTP authorization denial from inventory.
4. On an authenticated connection, the inventory proxy checks the peer identity, HTTP method, and path.
5. If the rule matches, inventory handles the lookup and sends the stock response. The response still has to arrive within the applicable time limits.
6. If no rule matches, the receiving proxy returns `HTTP 403` without invoking the inventory handler. Checkout's `RestClient` raises an exception for the upstream error status; checkout does not automatically return that status to its own caller.

**Key points**
- Inject sidecars at Pod creation and give each application a distinct ServiceAccount.
- Require mTLS for peer authentication, then grant access separately.
- Set time limits in Java as well as in the proxy; they protect different parts of the call.

## Under the Hood

Two different things happen before a production request arrives. The first is **traffic capture**, which directs a socket connection through the sidecar. On Linux, Istio's sidecar setup programs packet redirection rules in the Pod's network namespace, the network environment shared by its containers. Depending on how Istio is installed, this setup is performed by an init container or by the Istio CNI plugin. Both application and proxy use the Pod network, but the rules exclude the proxy's own outbound traffic from ordinary outbound recapture. Otherwise its attempt to forward a request could be redirected right back to itself.

The second is **proxy configuration**. `istiod` watches Services, endpoint information, and Istio resources. Envoy receives configuration over xDS, a family of discovery APIs that lets a proxy receive updates without restarting. A *listener* describes where Envoy accepts connections. An HTTP *route* matches properties such as the request path and names an upstream destination. An Envoy *cluster* is a logical group of upstream endpoints, not the Kubernetes cluster. An *endpoint* is an address and port the proxy can connect to. For this Service, Envoy learns the inventory Pod endpoints and can select one itself rather than sending its upstream connection to the Service's virtual IP for Kubernetes to select a backend.

The sidecar also needs credentials. The Istio agent uses the Pod's identity credentials to request a workload certificate from the configured certificate authority. A certificate authority signs certificates that peers agree to trust. In a standard Istio installation, `istiod` provides that signing service. The agent provides certificate material to Envoy through Secret Discovery Service, Envoy's API for supplying secrets. Certificate renewal and configuration changes can happen while both Java processes keep running.

When mTLS is established, the certificate identifies the workload, not the individual HTTP user. Istio uses a SPIFFE URI, a machine identity written as a URI: the checkout certificate's identity is `spiffe://cluster.local/ns/shop/sa/checkout` under the stated trust domain. The `principals` field in the authorization rule uses the corresponding value without the `spiffe://` prefix.

```mermaid
sequenceDiagram
    participant J as Checkout
    participant K as Pod network
    participant O as Outbound
    participant I as Inbound
    participant A as Inventory
    J->>K: Connect to Service address
    K->>O: Redirect connection
    J->>O: Send GET stock request
    alt New upstream connection needed
        O->>I: Establish mTLS connection and verify peer certificates
    else Authenticated connection available
        Note over O: Reuse existing upstream connection
    end
    O->>I: Send GET stock request
    I->>A: Forward allowed request
    A-->>I: Return stock JSON
    I-->>O: Return encrypted response
    O-->>J: Return HTTP response
```
1. `Checkout` builds the request with `RestClient`. The Service name resolves to a Service address; `Checkout` asks `Pod network` to connect to that address.
2. `Pod network` applies capture rules and redirects the connection to `Outbound`, the checkout Envoy. This makes the proxy the Java client's immediate peer even though the URL names inventory.
3. `Checkout` sends the stock request. `Outbound` uses the HTTP authority and path to find the route and looks up the configured upstream cluster.
4. `Outbound` selects an endpoint and opens or reuses an mTLS connection to `Inbound`, the inventory Envoy. A new connection negotiates TLS and verifies certificates before carrying HTTP. Reusing it avoids another handshake.
5. `Outbound` sends the request over that connection. `Inbound` has the authenticated peer identity and evaluates the method and path against the allow rule.
6. `Inbound` forwards the allowed request to `Inventory`, the Java process listening on port `8080`. This local hop is ordinary HTTP in this example.
7. `Inventory` handles the request and returns stock JSON to `Inbound`. The Java handler has not negotiated mesh TLS or looked up a ServiceAccount.
8. `Inbound` returns the encrypted response to `Outbound`. The proxy can record the request result without writing a business log or inspecting a database.
9. `Outbound` returns the HTTP response to `Checkout`. `RestClient` converts the JSON to `Stock`, and the waiting checkout handler continues.

Envoy uses worker threads with event loops: a worker can drive many connections as their sockets become readable or writable. The Java call shown here still waits synchronously on its caller's thread. Adding a proxy does not make this Java code asynchronous. CPU contention can delay proxy work even when the inventory JVM has spare capacity, and slow upstream calls can keep many checkout handlers waiting at once.

Routing and endpoint data are built ahead of the request. Endpoint selection, pool reuse, TLS handshakes when needed, and HTTP authorization occur in the data path. If `istiod` is briefly unreachable, already configured proxies can generally keep forwarding with their last accepted configuration and valid credentials. They may miss endpoint or policy changes, new proxies may not get their initial configuration, and a prolonged outage can interfere with certificate renewal. A healthy existing connection is not proof that the control plane is healthy.

### See It Yourself

Inspect what the proxy actually received, not just the resources the Kubernetes API accepted. Use an `istioctl` version appropriate for the mesh installation. These commands assume the lab has one active Pod per Deployment and no rollout in progress:

```bash
checkout_pod="$(kubectl get pods -n shop -l app=checkout \
  -o jsonpath='{.items[0].metadata.name}')"
inventory_pod="$(kubectl get pods -n shop -l app=inventory \
  -o jsonpath='{.items[0].metadata.name}')"

istioctl proxy-status
istioctl proxy-config routes "$checkout_pod" -n shop -o json
istioctl proxy-config endpoints "$checkout_pod" -n shop \
  --cluster 'outbound|8080||inventory.shop.svc.cluster.local'
istioctl proxy-config secret "$inventory_pod" -n shop
```

Look for the inventory host and timeout in checkout's routes, Pod addresses in the inventory endpoint list, and certificate status in inventory's secrets. `proxy-status` helps check configuration synchronization; it does not prove that a particular request succeeded. If mesh access logging is enabled, repeat the stock request and inspect `kubectl logs -n shop "$inventory_pod" -c istio-proxy --tail=30`. Compare the receiving proxy's recorded status with the Java application's request log if it has one. A denied HTTP request can appear at the proxy without ever reaching the handler.

**Key points**
- Capture rules redirect connections; xDS tells Envoy what to do with them.
- Envoy selects a Pod endpoint and verifies a workload certificate without calling `istiod` for each request.
- Check effective proxy configuration and request evidence separately.

## Design for Load and Failure

A retry is another attempt at the same operation after a failure. The cost is not just extra latency. If Java and Envoy each make two attempts per incoming request, one checkout call can produce four inventory attempts when both layers use their full allowance. This is an upper-bound example, not a throughput prediction. It describes exactly the kind of multiplication that hurts when a dependency is already slow and both retry layers react to the same failures.

```mermaid
flowchart TD
    A["Upstream failure"] --> B{"Safe to repeat?"}
    B -->|"No or unknown"| C["Stop and resolve outcome"]
    B -->|"Yes"| D{"Time and capacity left?"}
    D -->|"No"| E["Return failure"]
    D -->|"Yes"| F["One bounded retry owner"]
```
1. An `Upstream failure` could mean a connection failed, a response was lost, or a time limit expired. Those signals do not all establish what the application did.
2. `Safe to repeat?` asks whether another attempt can cause harmful extra effects, not merely whether the request is easy to resend.
3. On `No or unknown`, `Stop and resolve outcome` means do not blindly retry. A reservation might require a lookup by operation ID or another application-defined way to resolve the result.
4. On `Yes`, `Time and capacity left?` asks whether another attempt fits within the caller's remaining time and whether the dependency can afford the extra load.
5. On `No`, `Return failure` preserves the time limit and avoids feeding more traffic into a slow dependency.
6. On `Yes`, `One bounded retry owner` means Java or the mesh owns a small, explicit attempt limit for that route. Inspect effective proxy configuration rather than assuming there are no installation defaults.

Here is the wrong shape for a write route. These are alternative `VirtualService` examples, not additional resources to apply in the read-only lab. They assume a future reservation handler and an authorization policy that permits it.

```yaml
apiVersion: networking.istio.io/v1
kind: VirtualService
metadata:
  name: inventory-reservations
  namespace: shop
spec:
  hosts:
    - inventory.shop.svc.cluster.local
  http:
    - match:
        - uri:
            exact: /reservations
      timeout: 500ms
      retries:
        attempts: 2 # Wrong: permit two retries on a write without a deduplication contract.
        retryOn: 5xx
      route:
        - destination:
            host: inventory.shop.svc.cluster.local
            port:
              number: 8080
```

A server can commit a reservation and then fail to send a successful response. An intermediary can also report a server error because a connection broke. Unless the application makes repetition safe, the right policy is to disable proxy retries explicitly on that route and avoid retrying the write in Java. For sidecar traffic, Istio does not merge separate VirtualServices that name the same host, so in a real cluster add this `/reservations` match to the existing `inventory` VirtualService rather than creating a second resource. Then verify the effective route configuration on the checkout proxy.

```yaml
apiVersion: networking.istio.io/v1
kind: VirtualService
metadata:
  name: inventory-reservations
  namespace: shop
spec:
  hosts:
    - inventory.shop.svc.cluster.local
  http:
    - match:
        - uri:
            exact: /reservations
      timeout: 500ms
      retries:
        attempts: 0 # Right: no proxy retry for this write.
      route:
        - destination:
            host: inventory.shop.svc.cluster.local
            port:
              number: 8080
```

If the business needs safe retries, use an idempotency key: a caller-generated identifier that stays the same across attempts at one logical operation. Inventory must bind the key to the request and record the outcome atomically with the reservation. Reusing the key then returns the recorded result rather than reserving stock again. A header that the proxy forwards but the application never persists gives you no such guarantee.

A timeout bounds waiting at a particular layer; it is not a cancellation guarantee for a Java handler or its database work. A route timeout also does not cover all client-side work, such as DNS resolution before the request reaches Envoy. Plan from the caller's total deadline, the time by which it must respond, and leave time for response mapping or fallback after the upstream call fails. For sustained overload, timeouts alone are not enough: callers may continue admitting work faster than inventory can finish it.

Measure proxy CPU, memory, and restarts alongside Java metrics. New connections cost handshakes; pooled connections save that work but still consume resources. Excessive logging and labels with many distinct values can increase processing and storage costs. Put route templates rather than SKU values into metric dimensions. During load tests, compare the number of incoming checkout requests with upstream attempts and watch waiting threads, errors, and end-to-end latency together. A stable inventory handler duration can hide time spent waiting before the handler starts.

**Key points**
- Assign one retry owner and verify the effective attempt limit.
- Treat a timed-out write as an unknown outcome until the application resolves it.
- Budget proxy resources and observe queueing and retries, not just handler time.

## What a Service Mesh Is NOT

```mermaid
flowchart LR
    A["Request decisions"] --> B["Workload access"]
    A --> C["Network reachability"]
    A --> D["Business permission"]
    B --> E["Mesh policy"]
    C --> F["Service and network policy"]
    D --> G["Java authorization"]
```
1. `Request decisions` separates three questions that can otherwise get lumped together as security.
2. `Workload access` asks which authenticated workload can use a route. `Mesh policy` can answer that using certificates and request attributes.
3. `Network reachability` asks how a connection finds a backend and whether it may reach it at all. `Service and network policy` are separate Kubernetes concerns: the Service supplies discovery and the network policy controls allowed traffic when the cluster enforces it.
4. `Business permission` asks whether this person or tenant may see a specific record or perform an operation. `Java authorization` decides that where the application has user and domain context.

### Not a Replacement for Services or Network Policies

Keep the Service name in application configuration. Istio uses Service and endpoint information to route requests; it does not make stable discovery unnecessary. A Kubernetes `NetworkPolicy` is a separate resource for restricting network traffic. Mesh authorization applies where the mesh actually intercepts and checks the traffic. Do not assume it protects an excluded port or a workload that never received a sidecar. Confirm that your network controls cover those paths where needed.

### Not End-User Authorization

The mTLS certificate tells inventory that it is talking to checkout. It does not tell inventory which shopper initiated the request or whether that shopper owns order `1234`. If inventory needs that decision, it needs a trusted user identity and application rules that understand ownership. Do not treat a caller-supplied user header as verified just because the connection carrying it used mTLS.

### Not a Requirement for Every Cluster

If your immediate problem is reaching an application from outside Kubernetes, an edge gateway is the component that accepts and routes that inbound traffic. That does not require meshing every internal request. If your immediate problem is an inventory query that scans millions of rows, a sidecar will not fix the query. Adopt the mesh when shared workload identity, policy, or network diagnostics justify the data-plane cost and the operational ownership.

**Key points**
- Keep discovery, network reachability, workload access, and business permission separate.
- An authenticated workload is not an authenticated end user.
- Use a mesh to solve an internal communication problem you can name and measure.

## Putting It All Together

A practical rollout starts with the checkout-to-inventory path, not a namespace-wide switch to strict transport in a live system. The lab can start strict because both endpoints are new. In a migration, identify every inventory caller first, including scheduled jobs and traffic from outside the namespace. A permissive mTLS policy can accept both plaintext and mTLS during migration; it does not cause plaintext callers to acquire a workload identity. An identity-based allow policy can therefore break old callers even before you switch transport to strict.

```mermaid
flowchart TD
    A["Baseline stock traffic"] --> B["Inject pilot Pods"]
    B --> C["Verify identity and route"]
    C --> D["Require mTLS and allow GET"]
    D --> E{"Calls and load acceptable?"}
    E -->|"Yes"| F["Expand one dependency"]
    E -->|"No"| G["Restore prior policy"]
    G --> C
```
1. `Baseline stock traffic` records which callers use inventory, how often they fail, and how long the Java request takes before you change the path.
2. `Inject pilot Pods` creates new Pods with sidecars in a controlled slice. Check that both contain a ready proxy before expecting a mesh path.
3. `Verify identity and route` checks the actual endpoint list, workload certificate, and request evidence. Test from the checkout ServiceAccount and from a different meshed ServiceAccount that should not be granted access.
4. `Require mTLS and allow GET` narrows the pilot once its legitimate callers are ready. Verify that checkout succeeds, a different authenticated workload receives a denial, and a plaintext caller cannot reach the handler through the protected port.
5. `Calls and load acceptable?` is a decision based on success rates, latency, upstream attempts, and resource limits under representative demand, not just one successful `curl`.
6. On `Yes`, `Expand one dependency` repeats the exercise for the next useful call path without assuming it has the same rules or time limits.
7. On `No`, `Restore prior policy` returns to a reviewed configuration. Then go back to `Verify identity and route`: a successful apply does not mean every proxy has accepted the change.

For a live pilot, keep the previous reviewed policy manifests in version control and prepare the rollback before the change. Assuming these directories are dedicated to the pilot's mesh resources, you can compare and reapply the prior definitions without recreating the Java Deployments:

```bash
kubectl diff -f mesh/previous/
kubectl apply -f mesh/previous/
istioctl proxy-status
```

Reapplying prior definitions does not remove resources introduced only by the failed revision. Include explicit removals for those in the rollback, and repeat the allowed and denied calls afterward. Removing sidecars is a different operation: change the injection configuration and replace the affected Pods as part of a coordinated rollout, accounting for any destinations that still require mesh identity.

The useful result is not simply that Envoy runs in both Pods. It is that `inventory` can say which workload may read stock, `checkout` stops waiting on a stalled response within the limits you designed, and operators know where to look when a call fails. The reservation still belongs to the application. Keep its correctness independent of the proxy.

**Key points**
- Migrate one call path at a time and test allowed, denied, and plaintext callers.
- Judge the rollout under load and verify policy changes on the proxies.
- Keep mesh policy reversible and business correctness in the Java application.
