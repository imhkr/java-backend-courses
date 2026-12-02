# Services

Checkout calls Catalog at `10.244.2.17:8080`. That address belongs to a Pod, the unit Kubernetes uses to run one or more containers together. The call works until a rollout replaces the Catalog Pod and its replacement gets a different IP address. Now Checkout is calling an address that no longer belongs to Catalog.

You could update Checkout every time Catalog moves. But Catalog runs three Pods, and any one of them can be replaced independently. Checkout would have to keep an accurate list of addresses, know which Pods can accept traffic, and decide where to connect.

Instead, give Checkout one address: `http://catalog/catalog`. Checkout connects to port `80` on the name `catalog`. Kubernetes can direct that connection to any eligible Catalog Pod listening on port `8080`. When a replacement Pod reports that it is ready to accept traffic, it can join that set without a Checkout release.

This fixes the address Checkout uses for its *next* connection. It does not move an open connection when its Pod disappears. That distinction explains why a Service can be configured correctly and you can still see errors during a rollout.

**A Kubernetes Service is an API object that gives clients a stable name for reaching a backend and, in the usual case, a stable virtual IP that forwards connections to eligible endpoints.**

## One Address, Many Pods

An **endpoint** is a network destination: for Catalog, a Pod IP paired with a TCP port. A **virtual IP** is an address clients can send traffic to even though it does not belong to a particular backend Pod. Kubernetes calls the internal virtual IP of a Service its **ClusterIP**. For a normal `ClusterIP` Service, endpoint changes do not change the address. Changing the Service to `ExternalName` clears the allocated IP without deleting the Service object.

A **namespace** is a scope for Kubernetes names and objects. Catalog and Checkout are in the `shop` namespace. The cluster’s Domain Name System, or **DNS**, lets Checkout resolve the short name `catalog` there. The second `catalog` in `http://catalog/catalog` is the HTTP path; the application, not the Service, handles it.

```mermaid
flowchart LR
    C["Checkout"]
    S["Catalog Service port 80"]
    A["Catalog Pod A port 8080"]
    B["Catalog Pod B port 8080"]
    D["Catalog Pod C port 8080"]
    C --> S
    S --> A
    S --> B
    S --> D
```
1. **Checkout** connects to **Catalog Service port 80** without knowing a Pod IP.
2. **Catalog Service port 80** can send a new connection to **Catalog Pod A port 8080** if that endpoint is eligible.
3. **Catalog Pod B port 8080** is another possible destination, not a second recipient of the same connection.
4. **Catalog Pod C port 8080** is a third possible destination. Replacing it changes the endpoint set, not the address Checkout uses.

The Service identifies its backends with a **selector**, a set of key-value matches against **labels** on Pods. A selector of `app: catalog` matches Pods with that label in the Service’s namespace. It does not match by Deployment name. Keep that label stable across releases; if you need a version label, add it separately.

### Choose How Clients Reach It

`spec.type` controls how a Service is presented. Start with `ClusterIP` when the caller already runs in the cluster. Each additional way into the cluster adds something to configure and diagnose.

| Configuration | What it gives you |
|---|---|
| `type: ClusterIP` | An internal virtual IP. This is the default and is enough for Checkout. |
| `type: NodePort` | A port on eligible node addresses in addition to the ClusterIP. Clients still need a route to a node and permission to reach that port. |
| `type: LoadBalancer` | A request for an external load balancer from a cluster integration. Its address can be private or public, and provisioning can lag behind creation of the Service. |
| `type: ExternalName` | A DNS alias to another name. It creates no virtual IP or forwarding path and does not rewrite HTTP host names. |

A **headless Service** is a separate choice, not another `type`. Set `clusterIP: None` when clients need backend addresses directly rather than one virtual IP. For a selector-backed headless Service, DNS normally returns the ready endpoint addresses. The client then has to choose among those addresses and respond to changes. Checkout does not need that responsibility.

**Key points**
- Use `ClusterIP` when callers run inside the cluster and need one stable destination.
- A selector matches Pod labels in the Service’s namespace, not the name of a Deployment.
- The Service address survives Pod replacement; existing connections do not move with it.

## Give the Java App a Service

Use three Catalog Pods and a small HTTP endpoint that returns the name of the Pod that answered. The response makes backend selection visible without requiring logs. It also gives the lab a simple readiness probe: a check that tells Kubernetes whether this Pod should receive traffic.

### Build Catalog

In `src/main/java/com/example/catalog/CatalogApplication.java`, put the application and its controller in the same package. Kubernetes supplies `POD_NAME`; the `local` fallback lets you run the application outside the cluster.

```java
package com.example.catalog;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class CatalogApplication {
    public static void main(String[] args) {
        SpringApplication.run(CatalogApplication.class, args);
    }
}

@RestController
class CatalogController {
    private final String podName;

    CatalogController(@Value("${POD_NAME:local}") String podName) {
        this.podName = podName;
    }

    @GetMapping(value = "/catalog", produces = MediaType.TEXT_PLAIN_VALUE)
    public String catalog() {
        return "catalog from " + podName + "\n";
    }
}
```

Set the actual listening port in `src/main/resources/application.yml`. This setting controls the embedded web server. The Kubernetes port declaration you will add next is metadata; it does not open a socket in Java.

```yaml
server:
  port: 8080
```

Use this `pom.xml` to build an executable Spring Boot JAR with Java 25.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>4.2.0</version>
  </parent>
  <groupId>com.example</groupId>
  <artifactId>catalog</artifactId>
  <version>1.0.0</version>
  <properties>
    <java.version>25</java.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
  </dependencies>
  <build>
    <finalName>catalog</finalName>
    <plugins>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin>
    </plugins>
  </build>
</project>
```

The `Dockerfile` runs the JAR as the container’s main process.

```Dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/catalog.jar catalog.jar
ENTRYPOINT ["java", "-jar", "/app/catalog.jar"]
```

### Connect the Ports

A **Deployment** maintains the desired number of Pods from a template. In `catalog-deployment.yaml`, the template gives every Catalog Pod the label `app: catalog`. It also gives TCP port `8080` the name `http`. The readiness probe uses that name to check the application directly on each Pod.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: catalog
spec:
  replicas: 3
  selector:
    matchLabels:
      app: catalog
  template:
    metadata:
      labels:
        app: catalog
    spec:
      containers:
        - name: catalog
          image: registry.example.com/team/catalog:1.0.0
          env:
            - name: POD_NAME
              valueFrom:
                fieldRef:
                  fieldPath: metadata.name
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /catalog
              port: http
            periodSeconds: 5
```

In `catalog-service.yaml`, `port` is what clients dial. `targetPort` is the destination port on a selected Pod. A named `targetPort` asks Kubernetes to resolve the port from the Pod declaration. The Service port name `web` and the Pod port name `http` are independent.

```yaml
apiVersion: v1
kind: Service
metadata:
  name: catalog
spec:
  type: ClusterIP
  selector:
    app: catalog
  ports:
    - name: web
      protocol: TCP
      port: 80
      targetPort: http # Resolve the selected Pod's named port.
```

```mermaid
flowchart LR
    S["Catalog Service port web: TCP 80"]
    J["Spring Boot listener in selected Pod: TCP 8080"]
    SEL["Service selector: app=catalog"]
    L["Pod label: app=catalog"]
    T["Service targetPort: http"]
    P["Selected Pod port declaration: http = TCP 8080"]
    SEL -. matches .-> L
    T -. resolves against .-> P
    S -->|TCP connection| J
```
1. **Catalog Service port web: TCP 80** is the entry point clients use. They do not specify `web` in the URL.
2. **Service selector: app=catalog** matches **Pod label: app=catalog**, which makes the Pod a candidate for that Service. A matching label does not make an unready Pod ready.
3. **Service targetPort: http** resolves against **Selected Pod port declaration: http = TCP 8080**, which gives Kubernetes the numeric destination.
4. **Spring Boot listener in selected Pod: TCP 8080** is the actual socket that accepts the connection. If the Java configuration disagrees with the Pod declaration, the manifest cannot fix the listener.

Replace the example registry in both the build command and the Deployment with one your cluster can pull from. Run these commands against a lab cluster; create `shop` only if it does not already exist.

```bash
catalog_image=registry.example.com/team/catalog:1.0.0
mvn package
docker build -t "$catalog_image" .
docker push "$catalog_image"

kubectl create namespace shop
kubectl -n shop apply -f catalog-deployment.yaml -f catalog-service.yaml
kubectl -n shop rollout status deployment/catalog --timeout=120s
```

Create a temporary caller in the same namespace. The request must originate inside the cluster to test the path that Checkout uses.

```bash
kubectl -n shop run catalog-client \
  --image=curlimages/curl:8.14.1 --restart=Never \
  --command -- sleep 3600
kubectl -n shop wait --for=condition=Ready pod/catalog-client --timeout=90s
kubectl -n shop exec catalog-client -- \
  curl -fsS --connect-timeout 2 --max-time 5 http://catalog/catalog
```

A successful response starts with `catalog from` and includes one Pod name. It proves that this caller reached one backend through the Service. It does not prove that all three Pods can answer.

**Key points**
- The application opens `8080`, the Pod declares `http: 8080`, and the Service maps `80` to `http`.
- A named `targetPort` follows the Pod declaration, not the Service port name.
- Test from a Pod to exercise the same network path as an in-cluster caller.

## Under the Hood

Two jobs happen on different schedules. First, Kubernetes computes which destinations should serve an address and configures forwarding on the nodes. Later, a client opens a connection and the node applies that forwarding. Understanding the gap between those jobs tells you what to inspect when the Service exists but traffic fails.

### From YAML to Forwarding Rules

When you run `kubectl -n shop apply -f catalog-service.yaml`, `kubectl` submits the Service to the Kubernetes API server. On first creation, because the manifest requests a ClusterIP but does not specify its value, the API server allocates an address from the configured Service address range. It stores that value in `spec.clusterIP` along with the selector and ports. It does not wait for a matching Pod to become ready before completing the create.

The **EndpointSlice controller**, part of `kube-controller-manager`, watches changes to Services and Pods through the API. A **watch** is a stream of changes to Kubernetes objects. The controller keeps local caches and queues affected Services by namespace and name. A worker then reconciles a Service: it reads the current objects and computes what the endpoint records should contain. Queueing the work lets it process changes without doing all the computation inline on the watch stream.

An `EndpointSlice` is an API object that holds a group of endpoint addresses, their conditions, and a shared port list. For Catalog, the controller selects Pods in `shop` with `app: catalog`, takes their Pod IPs, and resolves `http` to `8080`. It writes slices associated with the Service. If different Pods resolve the same port name to different numeric ports during a rollout, they can appear in different slices with different port lists. The client still dials `80`.

The **kubelet**, the agent on each node, runs the HTTP readiness probe against the Pod directly and reports Pod status to the API server. It does not probe through the Service: that could hit a different Pod and incorrectly make the failing Pod look ready. An unready Pod can still appear in a slice with `conditions.ready: false`. An address listed in a slice is not necessarily a destination for normal new traffic.

```mermaid
sequenceDiagram
    participant K as kubectl
    participant A as API server
    participant N as kubelet
    participant S as Slice controller
    participant P as kube-proxy
    Note over K,P: One possible order for independent watch events
    K->>A: Apply Service
    A->>A: Allocate and store ClusterIP
    A-->>S: Service watch event
    A-->>P: Service watch event
    N->>A: Report Pod readiness
    A-->>S: Pod watch event
    S->>A: Write EndpointSlice
    A-->>P: EndpointSlice watch event
    P->>P: Sync node forwarding rules
```
1. **kubectl** submits the Service configuration to the **API server**.
2. The **API server** assigns and stores the ClusterIP when it creates the Service. Updating the endpoints does not allocate another IP.
3. The **Slice controller** and **kube-proxy** observe the Service through independent watches. The proxy can see the Service before any EndpointSlice has been written.
4. **kubelet** reports Pod readiness to the **API server** after checking the Pod. This can happen before or after Service creation.
5. The **Slice controller** observes Pod changes through a separate watch and reconciles using the latest state it has observed.
6. The **Slice controller** writes an `EndpointSlice` to the **API server**, recording the destination addresses, ports, and conditions.
7. **kube-proxy** observes the Slice through its own EndpointSlice watch. The controller and the proxy do not call each other.
8. **kube-proxy** syncs forwarding rules on its node. The sync is asynchronous, so an updated slice is not proof that every node has applied it.

In a cluster that runs `kube-proxy`, the proxy on each node builds its initial view of Services and EndpointSlices and then keeps it current. It handles changes in user space and programs the node’s **data plane**, the part that forwards packets. Linux `iptables` mode is the concrete example below. Clusters using `nftables` mode or a replacement data plane can implement the same Service contract without those `iptables` chains.

### From a Java Client Connection to a Pod

Suppose Checkout resolves `catalog` to `10.96.24.80` and needs a new TCP connection. The first packet, called a **SYN**, asks the peer to start that connection. In `iptables` mode, Linux rules installed by `kube-proxy` match the destination `10.96.24.80:80`. Kubernetes has not started a process that listens on that address. The kernel applies forwarding rules to the packet.

The `KUBE-SERVICES` chain dispatches traffic for the Service IP and port to Service-specific rules. Those rules select an eligible endpoint, normally using probabilistic selection when there is more than one and no affinity setting changes the choice. The kernel performs **destination network address translation**, or **DNAT**: it changes the destination from `10.96.24.80:80` to, for example, `10.244.2.17:8080`. **Connection tracking** stores the mapping so subsequent packets in that connection use the same destination and reply packets can be translated in reverse.

```mermaid
sequenceDiagram
    participant C as Checkout
    participant N as Node kernel
    participant P as Catalog Pod
    C->>N: Send SYN to ClusterIP port 80
    N->>N: Pick endpoint and track flow
    N->>P: Forward SYN to Pod port 8080
    P-->>N: Reply from Pod port 8080
    N-->>C: Reverse NAT and forward reply
    C->>N: Send HTTP on same connection
    N->>P: Forward HTTP to same Pod
    P->>P: Tomcat dispatches to DispatcherServlet
    P->>P: Spring MVC invokes the controller
    P-->>N: Return HTTP response
    N-->>C: Forward response as Service IP
```
1. **Checkout** sends a TCP SYN to the ClusterIP on port `80`; the **Node kernel** on Checkout’s node processes it.
2. The **Node kernel** selects an eligible endpoint and records the translation for this connection.
3. The **Node kernel** forwards the rewritten packet to **Catalog Pod** on port `8080`. The Pod network carries it to the destination node if the Pod is remote.
4. **Catalog Pod** replies from port `8080`. The TCP stack responds to the SYN; the Java controller has not been called yet.
5. The **Node kernel** reverses the translation on the reply so **Checkout** sees the peer it dialed. The final TCP handshake packet is omitted from the picture.
6. **Checkout** sends its HTTP request on the established connection. The **Node kernel** finds the existing mapping instead of selecting another endpoint.
7. The **Node kernel** forwards the request to the same **Catalog Pod**. Embedded Tomcat dispatches it to `DispatcherServlet`, and Spring MVC selects and invokes the controller method.
8. **Catalog Pod** returns the response with its Pod name in the body.
9. The **Node kernel** forwards the translated response to **Checkout**, which continues to see the Service IP and port as its peer.

No `kube-proxy` request thread reads `/catalog`, parses headers, or chooses a Pod for the next HTTP request. The controller and proxy do work when Kubernetes objects change; the kernel does forwarding work as packets arrive. Tomcat does application work only after traffic reaches the Pod.

### See It Yourself

Read the stored ClusterIP and port mapping, then watch the EndpointSlices while you run the rollout in the final section from another terminal.

```bash
kubectl -n shop get service catalog -o yaml
kubectl -n shop get endpointslices \
  -l kubernetes.io/service-name=catalog --watch -o yaml
```

Look at `ports`, `endpoints[].addresses`, and `endpoints[].conditions`. The addresses and conditions change as Pods come and go. The Service keeps its ClusterIP. If you also have shell access to the caller’s Linux node and have confirmed `iptables` mode, `sudo iptables -t nat -S KUBE-SERVICES` lets you find the rule matching that IP and port.

**Key points**
- The API server allocates the Service IP; the EndpointSlice controller computes the backend records.
- EndpointSlice updates and node forwarding updates are separate, asynchronous steps.
- In `iptables` mode, the kernel translates packets and tracks connections; `kube-proxy` programs the rules.

## How Services Fail Under Load

Start with where the failure happens. A bad selector breaks endpoint selection. A bad target port breaks delivery to an otherwise ready Pod. Connection reuse can make every request reach a valid Pod and still leave two replicas idle. These failures need different fixes.

```mermaid
flowchart TD
    A["Call Catalog from the failing caller's Pod"]
    B{"Any ready Catalog endpoints"}
    C["Check selector and readiness"]
    D{"Direct call to Pod port works"}
    E["Check listener and Pod path"]
    F["Compare ClusterIP and name"]
    A --> B
    B -->|No| C
    B -->|Yes| D
    D -->|No| E
    D -->|Yes| F
```
1. **Call Catalog from the failing caller’s Pod** when possible. If you use a separate diagnostic Pod, match the caller’s node, DNS configuration, and applicable network policies as closely as possible.
2. **Any ready Catalog endpoints** asks whether the Service has destinations Kubernetes considers ready.
3. On **No**, **Check selector and readiness**: confirm that the Pods match the Service and that their readiness checks succeed.
4. On **Yes**, **Direct call to Pod port works** asks whether a selected ready Pod can actually answer on the destination port listed in the slice.
5. On **No**, **Check listener and Pod path**: compare the port with the Java listener, then check whether the caller can reach that Pod.
6. On **Yes**, **Compare ClusterIP and name**: if the IP call works but the name call fails, investigate DNS from that caller; if both fail, inspect the Service’s forwarding path and any traffic restrictions.

### Ready Pods, Wrong Destination

First, compare the Service selector with actual Pod labels. Then inspect the slices. In a disposable namespace, you can reproduce a mismatch by temporarily changing just the selector.

```bash
kubectl -n shop get pods -l app=catalog --show-labels

kubectl -n shop patch service catalog --type=merge \
  -p '{"spec":{"selector":{"app":"catalog-v2"}}}' # Wrong: matches no lab Pods.
kubectl -n shop get endpointslices -l kubernetes.io/service-name=catalog -o yaml

kubectl -n shop apply -f catalog-service.yaml # Right: restore app=catalog.
```

Run the slice query again if it still shows the previous addresses immediately after the patch. The Service keeps its DNS name and ClusterIP throughout this exercise. A successful name lookup tells you nothing about whether the selector found a destination.

A wrong numeric `targetPort` gives a different symptom. Here the kubelet probes `http` on `8080`, so it can report the Pod ready while the Service sends connections to `8081`.

```yaml
ports:
  - name: web
    port: 80
    targetPort: 8081 # Wrong: the Java process listens on 8080.
```

```yaml
ports:
  - name: web
    port: 80
    targetPort: http # Right: use the Pod port also used by the probe.
```

For this IPv4 lab, set `pod_ip` to a ready endpoint address and `endpoint_port` to the TCP port for `web` in the same EndpointSlice. The port is `8081` with the wrong mapping and `8080` after the correction has reached the slice.

```bash
pod_ip=10.244.2.17
endpoint_port=8081
service_ip=$(kubectl -n shop get service catalog -o jsonpath='{.spec.clusterIP}')

kubectl -n shop exec catalog-client -- \
  curl -fsS --connect-timeout 2 --max-time 5 "http://${pod_ip}:${endpoint_port}/catalog"
kubectl -n shop exec catalog-client -- \
  curl -fsS --connect-timeout 2 --max-time 5 "http://${service_ip}/catalog"
```

### Healthy Endpoints, Uneven Traffic

A Java HTTP client commonly pools connections: it keeps a socket open so later requests can reuse it. That saves connection setup and, for HTTPS, repeated TLS handshakes. It also means one busy client can send many requests to the same Pod. HTTP/2 can carry several requests concurrently on one connection, making the skew more visible. Adding replicas does not redistribute an already-open socket.

Compare two URLs in one `curl` invocation, where the client can reuse a socket, with repeated invocations, which open fresh connections. Neither test promises a particular order of Pod names.

```bash
kubectl -n shop exec catalog-client -- \
  curl -fsS http://catalog/catalog http://catalog/catalog # Can reuse one socket.

for attempt in 1 2 3 4 5; do
  kubectl -n shop exec catalog-client -- \
    curl -fsS --connect-timeout 2 --max-time 5 http://catalog/catalog
done
```

In production, compare request rates and latency by Pod before changing the client pool. Disabling connection reuse can trade one hot Pod for more handshakes and open sockets. If you need distribution by request, a TCP Service is the wrong layer to enforce it.

### A Rollout Is Not a Connection Handoff

When a Pod starts terminating, its endpoint normally stops being ready for new traffic, but the update takes time to reach the nodes. Also, `kube-proxy` can fall back to serving, terminating endpoints when no suitable ready ones remain. Removing an endpoint from ordinary new-connection selection does not transfer any connection that already went there.

Give your application time to finish in-flight requests before it exits. Give callers a connection timeout and a request deadline, so a disappearing backend does not hold work indefinitely. If you retry, bound the attempts and retry only when the operation is safe to repeat. A lost response does not tell you whether the server ran the operation.

**Key points**
- No ready endpoints points you toward selector and readiness; a wrong target port can fail even with ready endpoints.
- Check traffic by Pod before blaming the Service for uneven request rates.
- Treat endpoint removal, graceful shutdown, and client deadlines as separate protections.

## What a Service Is NOT

A Service answers a reachability question: where can a caller connect? It does not decide how many processes exist, what an HTTP path means, or who should be allowed to connect.

```mermaid
flowchart LR
    Q["What do you need to change"]
    D["Replica count: Deployment and ReplicaSets"]
    H["HTTP path routing"]
    A["Caller access"]
    Q --> D
    Q --> H
    Q --> A
```
1. **What do you need to change** separates address stability from three other responsibilities.
2. For **Replica count: Deployment and ReplicaSets**, set the desired count on the Deployment. The Deployment controller manages ReplicaSets, whose controller creates or removes Pods. The EndpointSlice controller updates the endpoint records for the Service.
3. **HTTP path routing** belongs to the application or an HTTP router. A TCP Service forwards connections without interpreting paths.
4. **Caller access** belongs to network policy and application security. Selecting backends does not authorize callers.

### Not a Deployment

The Service can exist before any Catalog Pod starts, or after the Deployment has been scaled to zero. It will still have a ClusterIP but no ready endpoints. Conversely, replacing Pods does not require replacing the Service. You can inspect the two objects together and see that desired replicas and the Service address are separate pieces of state.

```bash
kubectl -n shop get deployment/catalog service/catalog
```

### Not an HTTP Router

Both `/catalog` and `/missing` reach the same Service port. Spring MVC, the application’s HTTP framework, decides whether a handler exists. In this lab, an HTTP `404` for `/missing` is evidence that the request reached an HTTP server, not that the Service failed to forward it. Use an HTTP router when the path should select between different backends.

```bash
kubectl -n shop exec catalog-client -- \
  curl -sS -o /dev/null -w '%{http_code}\n' \
  --connect-timeout 2 --max-time 5 http://catalog/missing
```

### Not an Access Policy

`ClusterIP` is an internal exposure choice, not a rule that says “only Checkout may call Catalog.” The Service selector says which Pods *receive* traffic, not which Pods may send it. Use a network policy to restrict network paths where your cluster supports that enforcement. Authenticate callers to establish their identity, and authorize their requests to determine what that identity may do.

**Key points**
- Scale the Deployment, not the Service.
- An HTTP response is different from a failure to reach the Service.
- Internal exposure is not caller authorization.

## Putting It All Together

Verify the property you wanted at the start: Checkout should keep the same destination when Catalog Pods are replaced. Record the ClusterIP, restart the Deployment, and call the same name from the same client Pod. Keep the EndpointSlice watch running in another terminal so you can compare what changes with what stays fixed.

```mermaid
flowchart LR
    A["Record Catalog ClusterIP"]
    B["Roll out Catalog Pods"]
    C["Watch EndpointSlices change"]
    D["Call the same Catalog URL"]
    E["Compare the ClusterIP"]
    A --> B
    B --> C
    C --> D
    D --> E
```
1. **Record Catalog ClusterIP** before changing the Deployment so you have a baseline for the Service address.
2. **Roll out Catalog Pods** to replace the backends while leaving the Service object alone.
3. **Watch EndpointSlices change** as the rollout proceeds. New Pod addresses and readiness conditions take the place of the old ones.
4. **Call the same Catalog URL** after the rollout from the in-cluster client. The response identifies a Pod without requiring the client to know its IP.
5. **Compare the ClusterIP** with the original value. The addresses behind it changed; the address the client used did not.

```bash
(
  set -e
  before=$(kubectl -n shop get service catalog -o jsonpath='{.spec.clusterIP}')
  test -n "$before"

  kubectl -n shop rollout restart deployment/catalog
  kubectl -n shop rollout status deployment/catalog --timeout=120s

  kubectl -n shop exec catalog-client -- \
    curl -fsS --connect-timeout 2 --max-time 5 http://catalog/catalog

  after=$(kubectl -n shop get service catalog -o jsonpath='{.spec.clusterIP}')
  test "$before" = "$after"
)
```

This is a test of stable addressing, not a test of zero errors during the rollout. For the latter, run traffic throughout the change and measure failures and latency from the caller’s perspective, using the same connection reuse and deadlines as your application. The Service gives Checkout a stable place to connect; your rollout and client behavior determine what Checkout experiences while the backends change.

**Key points**
- Keep the Service and its selector stable while the Deployment replaces Pods.
- Verify endpoint changes and client reachability from inside the cluster.
- Test address stability and uninterrupted traffic separately.
