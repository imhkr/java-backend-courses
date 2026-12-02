# Ingress and the Gateway API

Your Spring Boot orders app runs in two Pods, the Kubernetes units that hold its containers. Inside the cluster, callers use a Service named `orders`. The Service gives them a stable name and port even when Kubernetes replaces both Pods. Outside the cluster, a browser has no way to reach that internal address.

The first fix is to give orders its own public load balancer. Then inventory needs one, then returns. Soon every team has a separate public address to monitor, a certificate to renew, and a decision to make about where incoming requests should go.

Instead, put an HTTP proxy at the edge, where traffic enters the cluster. The proxy accepts requests and forwards them on the caller’s behalf. It can send requests for `orders.example.com/orders/42` to the orders Service and send requests for another hostname or path somewhere else. The Java application keeps serving the same endpoint.

Now the question is who gets to change what. With an Ingress, the application team can declare its host and path rules against a platform-provided proxy. With the Gateway API, the platform team can also declare who may attach routes to a particular port and hostname. A controller, a process that watches Kubernetes objects and acts on them, makes either declaration take effect.

**Kubernetes edge routing uses Ingress or Gateway API resources to tell a controller which incoming HTTP requests an edge proxy should send to which Services.**

## One Public Address, Many Backends

Start with the URL `http://orders.example.com/orders/42`. The Domain Name System, or DNS, resolves `orders.example.com` to an address the client can connect to. After connecting, the client still sends the hostname as part of the HTTP request: in the `Host` header for HTTP/1.1 or the `:authority` field for HTTP/2. The proxy can therefore distinguish two hostnames even when they resolve to the same address.

The proxy checks the path next. In this lesson, `/orders` is a path prefix matched on whole slash-separated segments. It matches `/orders` and `/orders/42`, but not `/orders-extra`. A match selects a backend, the destination that handles the request. It does not remove `/orders` from the path. The Spring controller still receives `/orders/42`.

```mermaid
flowchart LR
    A["Client"] --> B["Public entry point"]
    B --> C["Edge proxy"]
    C --> D["Orders Service"]
    C --> E["No matching route"]
    D --> F["Orders Pods"]
```
1. The **Client** resolves the hostname and connects to the **Public entry point**, such as a cloud load balancer address.
2. The **Public entry point** delivers the connection to the **Edge proxy**. The proxy reads the HTTP hostname and path.
3. A matching rule selects the **Orders Service** as the backend. This is a routing decision, not a promise that packets traverse the Service’s virtual IP.
4. With **No matching route**, the proxy does not send the request to orders. What the client gets depends on the proxy and any configured fallback.
5. The **Orders Service** identifies the **Orders Pods** that can serve its port. Depending on the implementation, the proxy can connect to an eligible Pod directly or send traffic through the Service’s virtual IP.

An `Ingress` declares HTTP rules and can name an `IngressClass` with `spec.ingressClassName`. An `IngressClass` identifies the implementation expected to handle the object. If the field is omitted, Kubernetes can assign a default class, and some controllers can be configured to handle Ingresses without a class. Creating an Ingress does nothing for traffic unless an installed controller handles it. The controller generally configures infrastructure that is shared across several Ingress objects; the object itself is not a proxy.

The Gateway API makes the pieces separately addressable. A `GatewayClass` identifies the implementation. A `Gateway` requests a traffic entry point and defines its listeners, which specify where and how the proxy accepts connections. An `HTTPRoute` attaches HTTP rules to a listener. A platform team can own the `Gateway` while application teams own their `HTTPRoute` objects. Both class types are cluster-scoped; Ingress, Gateway, and HTTPRoute objects live in namespaces.

Prefer the smaller change when it solves the problem. If a supported Ingress controller already serves one team’s straightforward host and path rules, moving the manifests may not buy you much. The Gateway API earns its extra objects when you need an explicit boundary between the people operating the entry point and the people shipping routes.

**Key points**
- DNS directs the connection to an address; the proxy routes the HTTP request by hostname and path.
- Prefix matching selects a backend without stripping the prefix.
- A routing object needs an installed controller; use the Gateway API when separate listener and route ownership matters.

## Run the Same Java Backend Both Ways

### Start With the Application

The app has one sample order endpoint and one readiness endpoint. Readiness means the Pod is available to receive Service traffic. The `/readyz` handler proves that this small app can serve HTTP; it makes no claim about a database or any other dependency.

Create `OrdersApplication.java` in a Java 25 Spring Boot application with `spring-boot-starter-webmvc`. The order status is fixed so that the exercise tests routing rather than storage.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class OrdersApplication {
    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}

@RestController
class OrdersController {
    @GetMapping("/orders/{id}")
    public OrderView getOrder(@PathVariable("id") long orderId) {
        return new OrderView(orderId, "PAID");
    }

    @GetMapping("/readyz")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void ready() {
    }

    public record OrderView(long id, String status) {
    }
}
```

Use `application.yml` to make the application’s listening port explicit.

```yaml
server:
  port: 8080
```

Build and publish the application image, then replace the example image in `workload.yaml` with a reference your cluster can pull. The Deployment requests two Pods. The Service selects those Pods by label. The Service’s client-facing port is `80`; its target is the named Pod port `http`, which is `8080`.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders
  namespace: shop
spec:
  replicas: 2
  selector:
    matchLabels:
      app: orders
  template:
    metadata:
      labels:
        app: orders
    spec:
      containers:
        - name: orders
          image: registry.example.net/course/orders:1.0.0
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /readyz
              port: http
---
apiVersion: v1
kind: Service
metadata:
  name: orders
  namespace: shop
spec:
  type: ClusterIP
  selector:
    app: orders
  ports:
    - name: http
      port: 80
      targetPort: http
```

A `ClusterIP` Service is intended for access within the cluster. Neither routing example needs to change it into a public Service. Create the namespaces on a fresh lab cluster, then apply the workload.

```bash
kubectl create namespace shop
kubectl create namespace edge
kubectl apply -f workload.yaml
kubectl -n shop rollout status deployment/orders
```

### Expose It With Ingress

This example assumes an installed Ingress controller with a reachable entry point. Run `kubectl get ingressclass` and replace `course-ingress` in `ingress.yaml` with the class your platform provides. The standard Ingress Service backend is in the same namespace as the Ingress, so both objects live in `shop`.

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: orders
  namespace: shop
spec:
  ingressClassName: course-ingress
  rules:
    - host: orders.example.com
      http:
        paths:
          - path: /orders
            pathType: Prefix
            backend:
              service:
                name: orders
                port:
                  number: 80 # Use the Service port, not the Pod port.
```

```bash
kubectl apply -f ingress.yaml
kubectl -n shop get ingress orders
```

Use the address of the Ingress entry point for `INGRESS_ADDRESS`. The address can be an IP or a load balancer hostname. If the controller does not report one on the Ingress, get the address from the platform that runs it. `curl --connect-to` lets you test before creating a DNS record: it changes where `curl` connects, not the hostname in the request.

```bash
curl -i --connect-to "orders.example.com:80:${INGRESS_ADDRESS}:80" \
  http://orders.example.com/orders/42
```

### Expose It With the Gateway API

This example assumes the Gateway API resource definitions and Envoy Gateway are installed, Envoy Gateway uses its default controller name, and its data plane has a reachable address. The data plane is the proxy infrastructure that handles live traffic. Check for the API resources with `kubectl api-resources --api-group=gateway.networking.k8s.io`. Finding them proves the API server knows the types, not that a controller is running.

Put the class in `gateway-class.yaml`. If your platform already provides a GatewayClass, use that class instead of creating this one.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: course-gateway
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
```

Put the listener in `gateway.yaml`. It accepts HTTP on port `80` for `orders.example.com`. The namespace selector uses the label Kubernetes sets from each namespace’s name. Only routes in `shop` are eligible to attach to this listener.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: public
  namespace: edge
spec:
  gatewayClassName: course-gateway
  listeners:
    - name: http
      protocol: HTTP
      port: 80
      hostname: orders.example.com
      allowedRoutes:
        namespaces:
          from: Selector
          selector:
            matchLabels:
              kubernetes.io/metadata.name: shop
```

Put the application rule in `orders-route.yaml`. `parentRefs` names the Gateway and the specific listener, not just the controller. The explicit `namespace: edge` matters: without it, the reference looks for a Gateway in `shop`.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: orders
  namespace: shop
spec:
  parentRefs:
    - name: public
      namespace: edge
      sectionName: http
  hostnames:
    - orders.example.com
  rules:
    - matches:
        - path:
            type: PathPrefix
            value: /orders
      backendRefs:
        - name: orders
          port: 80
```

```mermaid
flowchart LR
    A["Orders HTTPRoute"] --> B["Public Gateway"]
    B --> C["Course GatewayClass"]
    A --> D["Orders Service"]
    D --> E["Orders Pods"]
```
1. The **Orders HTTPRoute** asks to attach to the `http` listener on the **Public Gateway**. The listener must allow the route’s namespace and have a compatible hostname.
2. The **Public Gateway** names the **Course GatewayClass**, which tells the cluster which controller should handle the Gateway.
3. The **Orders HTTPRoute** also names the **Orders Service** and its port `80`. This reference answers where a matching request should go, not where the route attaches.
4. The **Orders Service** selects the **Orders Pods** by label and maps the Service port to the Pod port. The picture shows configuration relationships, not a series of network hops.

Apply the resources and read the Gateway and route status before testing. Set `GATEWAY_ADDRESS` to the reachable Gateway entry point, not the internal IP of an orders Pod.

```bash
kubectl apply -f gateway-class.yaml -f gateway.yaml -f orders-route.yaml
kubectl -n edge get gateway public
kubectl -n shop describe httproute orders

curl -i --connect-to "orders.example.com:80:${GATEWAY_ADDRESS}:80" \
  http://orders.example.com/orders/42
```

**Key points**
- Ingress and HTTPRoute can send traffic to the same unchanged Java workload.
- Route backends name Service port `80`; the orders container listens on `8080`.
- A cross-namespace route attaches only when it names the right parent and the listener allows its namespace.

## Under the Hood

### From a YAML File to Proxy Configuration

Follow `kubectl apply -f orders-route.yaml`. The first important split is between the control plane, which manages desired state, and the data plane, which answers requests. An HTTPRoute can be stored successfully while the proxy still has its previous configuration.

```mermaid
sequenceDiagram
    participant K as kubectl
    participant A as API server
    participant C as Controller
    participant P as Edge proxy
    K->>A: Apply HTTPRoute
    par Apply response
        A-->>K: Confirm object write
    and Controller watch stream
        A-->>C: Deliver watch event for stored change
    end
    C->>P: Publish proxy config
    C->>A: Report status
```
1. **kubectl** sends the **API server** the object change. The API server recognizes the type through a Custom Resource Definition, or CRD, which adds that resource type to the Kubernetes API.
2. The **API server** confirms the write to **kubectl** after accepting and storing the change. It has not established that the route can attach or that any client can reach it.
3. The **API server** delivers a watch event to the **Controller**. A watch is a stream of object changes; it lets the controller notice updates without polling each object separately.
4. The **Controller** resolves the related objects and publishes configuration to the **Edge proxy**. This is the successful path; an invalid reference or denied attachment changes what the controller can publish.
5. The **Controller** reports status to the **API server** so operators can see its decisions. Status updates and proxy propagation are asynchronous; the diagram is not a timing guarantee across controllers.

A controller does not have to fetch every referenced object from the API server for every change. In controllers built on Kubernetes’ `client-go`, a `SharedIndexInformer` is one way to maintain an indexed local cache from an initial list and subsequent watch events. Background workers reconcile changes: they compare the current objects with what should be configured and update the system. That work belongs to the controller, not to a thread serving a browser request.

To resolve this route, the controller needs the `HTTPRoute`, its `Gateway`, and the `GatewayClass` that selects the implementation. It checks whether the listener accepts routes from `shop` and whether its hostname overlaps the route hostname. It then resolves the route’s `backendRefs` to the `Service` named `orders` in `shop` and finds port `80`. An allowed attachment does not imply a usable backend; those checks can succeed or fail independently.

Kubernetes represents Service endpoints in `EndpointSlice` objects. The slices for `orders` are labeled `kubernetes.io/service-name=orders`. They carry endpoint addresses, readiness conditions, and ports. In this example they let an endpoint-based proxy use ready Pod addresses at port `8080`, even though the route refers to Service port `80`. When a Pod is replaced or stops being ready, endpoint information can change without anyone editing the route.

Envoy receives dynamic configuration through a family of APIs called xDS. In an endpoint-based Envoy setup, the configuration includes a `Listener` for incoming connections, a `RouteConfiguration` for HTTP matches, a `Cluster` for the upstream group, and a `ClusterLoadAssignment` for its endpoint addresses. These model different parts of the problem. Replacing an orders Pod changes the available destinations; it does not change which hostname or path matches. Other controllers can use different proxy machinery or send traffic to the Service virtual IP instead.

Ingress has the same separation between object writes and proxy updates. The API server already knows the built-in `Ingress` type. The controller determines which Ingresses to reconcile from their class and its own configuration, then translates their rules for its data plane. Do not expect an Ingress to have the same per-parent status conditions as an `HTTPRoute`.

### From an HTTP Request to the Java Method

```mermaid
sequenceDiagram
    participant U as Client
    participant P as Edge proxy
    participant J as Orders Pod
    U->>P: GET /orders/42
    P->>J: GET /orders/42
    J-->>P: 200 JSON
    P-->>U: 200 JSON
```
1. The **Client** reaches the **Edge proxy** through the public entry point and sends the hostname and `GET /orders/42`. The proxy uses configuration it already has; it does not ask the Kubernetes API where to send each request.
2. The **Edge proxy** matches the hostname and path and forwards `GET /orders/42` to an eligible **Orders Pod** in this endpoint-based example. With no rewrite configured, the path stays intact.
3. The **Orders Pod** matches the request to `getOrder`, binds `42` to `orderId`, and returns a JSON response to the **Edge proxy**.
4. The **Edge proxy** sends the response to the **Client** on the client-facing connection. That connection is separate from the one to the application.

Spring MVC builds its annotated handler mappings at startup. At request time, embedded Tomcat dispatches the request on a server thread to Spring MVC’s `DispatcherServlet`. Its `RequestMappingHandlerMapping` finds the method for `GET /orders/{id}`, and `RequestMappingHandlerAdapter` invokes it with the converted path variable. An HTTP message converter uses Jackson to write the returned record as JSON. The Java method does not know whether Ingress or a Gateway API route selected it.

### See It Yourself

Read the Gateway status and the route’s `status.parents`. For the parent in `edge`, look for `Accepted=True` and `ResolvedRefs=True`. The first means the controller accepted the route for that parent; the second means the route’s references resolved. On the Gateway, `Programmed=True` reports that the controller programmed the configuration. When a condition includes `observedGeneration`, compare it with the object’s `metadata.generation` to make sure the condition describes the spec you just applied.

```bash
kubectl -n edge get gateway public -o yaml
kubectl -n shop get httproute orders -o yaml
kubectl -n shop get endpointslices \
  -l kubernetes.io/service-name=orders -o yaml
```

Compare the edge request with a request straight to the application. Run the port-forward in one terminal and `curl` in another. A port-forward to a Service selects a Pod and forwards to the target port; it bypasses both the edge proxy and the normal Service virtual-IP path.

```bash
kubectl -n shop port-forward service/orders 18080:80
```

```bash
curl -i http://localhost:18080/orders/42
```

**Key points**
- An API write stores desired state; a controller must still turn it into proxy configuration.
- `Accepted`, `ResolvedRefs`, and `Programmed` answer different questions, and none proves external reachability.
- The proxy uses installed routing configuration; Spring MVC uses its own handler mappings.

## Production: TLS, Ownership, and Failure

### Terminate TLS Where Clients Connect

TLS encrypts the client connection and lets the client verify the server’s identity. TLS termination means the edge proxy handles that encrypted connection before forwarding the HTTP request. In this example the connection to the Java backend is still plain HTTP. If that hop must be encrypted too, design and verify it separately.

For an HTTPS-only lab, create a TLS Secret from a certificate valid for `orders.example.com` and its private key. A Secret is a Kubernetes object for sensitive data; do not commit the private key alongside the manifests.

```bash
kubectl -n edge create secret tls orders-tls \
  --cert=./tls.crt --key=./tls.key
```

Replace `gateway.yaml` with this definition, keeping the `gatewayClassName` you used in the HTTP lab. Change `sectionName: http` to `sectionName: https` in `orders-route.yaml`. This deliberately replaces the lab’s HTTP listener. For a live migration, add the new listener and attach the route before removing an old listener that still serves traffic.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: public
  namespace: edge
spec:
  gatewayClassName: course-gateway
  listeners:
    - name: https
      protocol: HTTPS
      port: 443
      hostname: orders.example.com
      tls:
        mode: Terminate
        certificateRefs:
          - kind: Secret
            name: orders-tls
      allowedRoutes:
        namespaces:
          from: Selector
          selector:
            matchLabels:
              kubernetes.io/metadata.name: shop
```

```bash
kubectl apply -f gateway.yaml -f orders-route.yaml
```

If Ingress is your entry point, add the certificate Secret in `shop` instead and reference it from the Ingress. This patch shows the equivalent TLS configuration for the lab. Keep the same `tls` field in the managed manifest if you retain the change. Do not assume either API automatically redirects HTTP to HTTPS.

```bash
kubectl -n shop create secret tls orders-tls \
  --cert=./tls.crt --key=./tls.key
kubectl -n shop patch ingress orders --type=merge \
  -p '{"spec":{"tls":[{"hosts":["orders.example.com"],"secretName":"orders-tls"}]}}'
```

Test with the real hostname in the URL. Server Name Indication, or SNI, is the hostname the client can send during the TLS handshake so the proxy can select a certificate. Setting an HTTP `Host` header after that handshake does not fix either SNI or certificate verification. If the lab uses a private certificate authority, add `--cacert ./lab-ca.pem` to the correct test.

```bash
# Wrong: the URL uses the entry point address as the TLS identity.
curl -i -H 'Host: orders.example.com' \
  "https://${GATEWAY_ADDRESS}/orders/42"

# Right: change the connection destination, not the TLS identity.
curl -i --connect-to "orders.example.com:443:${GATEWAY_ADDRESS}:443" \
  https://orders.example.com/orders/42
```

### Keep Attachment and Backend Permissions Separate

The listener’s `allowedRoutes` answers who may attach a route. It does not let that route reference any Service in the cluster. In the example, the route is in `shop` and its backend is also in `shop`, so no additional cross-namespace backend permission is needed. If the route references a Service in `inventory`, the target namespace must allow the reference with a `ReferenceGrant`. That object records the target owner’s consent; it is not a network firewall or an end-user permission.

Even with attachment and permissions settled, the port can be wrong. Here are two alternatives for the same `backendRefs` field. Both are valid YAML, but only the second refers to a port the Service exposes.

```yaml
backendRefs:
  - name: orders
    port: 8080 # Wrong: this is the container port.
```

```yaml
backendRefs:
  - name: orders
    port: 80 # Right: this is the Service port.
```

### Follow the First Failed Check

```mermaid
flowchart TD
    A["Test the public hostname"] --> B{"TLS handshake succeeds"}
    B -->|No| C["Check address and certificate"]
    B -->|Yes| D{"Gateway and listener programmed, route accepted, references valid?"}
    D -->|No| E["Inspect Gateway, listener, and route status"]
    D -->|Yes| F{"Ready endpoints exist"}
    F -->|No| G["Check selector and readiness"]
    F -->|Yes| H["Compare edge and app responses"]
```
1. **Test the public hostname** against the intended address and see whether the **TLS handshake succeeds**. If it does not, **Check address and certificate** before inspecting Spring mappings. You have not yet sent an HTTP request.
2. If the handshake succeeds, check whether the Gateway and intended listener report current `Programmed=True` and the intended route parent reports current `Accepted=True` and `ResolvedRefs=True`. If any check fails, **Inspect Gateway, listener, and route status**: verify the parent, namespace, listener, hostname, and Service port.
3. If route configuration looks correct, check whether **Ready endpoints exist**. If not, **Check selector and readiness**: confirm the Service selects the expected Pods and that those Pods pass the readiness probe.
4. With ready endpoints, **Compare edge and app responses**. A direct app request can expose a missing Java mapping. If the direct request works, inspect proxy access logs and upstream connectivity instead of treating the HTTP status alone as a diagnosis.

Under load, the proxy and the application can saturate independently. The edge might run short of connection capacity or CPU for TLS while the application has spare capacity. Or the proxy might be healthy while slow application requests hold server threads and upstream connections open. Compare edge request duration and upstream errors with application latency and ready endpoint count before choosing which tier to scale.

Retries can turn a slow backend into an overloaded one. If the client and proxy both retry, they can send more work just when the backend has the least capacity. Set an end-to-end time budget before adding retries, and do not retry a write unless repeating it is safe. The fixed `GET` in this lab does not demonstrate that safety for an order-creation request.

**Key points**
- Test TLS with the public hostname even when connecting to an unpublished address.
- A listener allowing a route is different from a target namespace allowing a backend reference.
- Find the first broken layer before tuning timeouts, retries, or capacity.

## What Kubernetes Edge Routing Is NOT

```mermaid
flowchart LR
    A["Client request"] --> B["Edge route match"]
    B --> C["Service backend"]
    C --> D["Orders application"]
    D --> E["Order access decision"]
```
1. A **Client request** gets an **Edge route match** based on the configured HTTP rules. The match answers where to send the request, not who sent it or what that person may do.
2. The **Edge route match** identifies the **Service backend**. The Service still defines the port and the set of workload endpoints.
3. The **Service backend** leads to the **Orders application**, which receives the path and runs its own handler matching.
4. The **Orders application** must make the **Order access decision** before returning protected data. The sample returns a fixture and deliberately has no access check.

### Not a Replacement for a Service

An `HTTPRoute` does not select Pods by label. In this design it points to a Service, and the Service ties the backend to the current Pods. Internal callers can continue using that Service without going out through the public edge. Do not send internal callers through the edge just to make the routing diagrams look alike; that adds a dependency and an extra hop.

### Not an Authorization Check

The Gateway listener can allow routes from `shop` without saying anything about whether Alice may read order `42`. A matching hostname and path do not prove who the caller is. Use authentication to establish identity and authorization to decide whether that identity may access the order. Keep those checks even when the edge has a separate policy for which teams may publish routes.

### Not a Portable Proxy Configuration File

The standard fields make a host, path, and Service route easier to move. They do not make every proxy option portable. Ingress annotations can be specific to one controller, and a Gateway API implementation may not support every optional feature your manifests describe. You can inspect the schema for filters, which modify request or response handling, but schema help is not evidence that your controller implements a particular filter.

```bash
kubectl explain httproute.spec.rules.filters
kubectl -n shop describe httproute orders
```

**Key points**
- Edge routing selects a destination; the Service still defines how to reach the workload.
- Permission to publish a route is not permission to read or change an order.
- Verify optional features against the selected controller, its reported status, and a real request.

## Putting It All Together

Keep the Java contract fixed: a client asks for `https://orders.example.com/orders/42`, and the app handles `GET /orders/42` on container port `8080`. Changing edge APIs should not require a changed Spring mapping, a public orders Service, or a client release.

For an existing Ingress with simple rules, stay with it if the controller meets your needs. If you need separately managed listeners and routes, start with one hostname on a Gateway. During migration, give the old and new entry points distinct reachable addresses so you can test each one deliberately.

```mermaid
flowchart LR
    A["Existing Ingress"] --> B["Parallel Gateway"]
    B --> C["Verify both addresses"]
    C --> D["Change DNS"]
    D --> E["Watch live traffic"]
    E -->|Healthy and old traffic drained| F["Retire old entry point"]
    E -->|Healthy but old traffic remains| E
    E -->|Regressing| G["Restore previous DNS"]
```
1. Keep the **Existing Ingress** serving while you configure the **Parallel Gateway**. Give both the same intended hostname, certificate coverage, and backend contract.
2. **Verify both addresses** with the hostname in the URL. Check a known-good request and a path that must not reach orders, such as `/orders-extra`.
3. **Change DNS** only after the new entry point works without bypassing certificate verification. This changes where clients resolving the public hostname connect.
4. **Watch live traffic** on both entry points. Clients with cached DNS answers or open connections can continue to use the old address after the change.
5. If traffic is healthy and the old address has drained, **Retire old entry point**. Check traffic rather than treating the advertised DNS cache lifetime as proof of a complete cutover.
6. If traffic regresses, **Restore previous DNS** and keep both entry points available while clients converge again. DNS rollback is not instantaneous either.

Before changing DNS, run the same request against both TLS entry points. Then use ordinary DNS resolution to check the public hostname after the change. For negative cases, confirm in edge logs which route and backend, if any, handled the request; a `404` by itself does not tell you where it came from.

```bash
for edge_address in "$INGRESS_ADDRESS" "$GATEWAY_ADDRESS"; do
  curl --fail-with-body --show-error \
    --connect-to "orders.example.com:443:${edge_address}:443" \
    https://orders.example.com/orders/42
done

dig +short orders.example.com
curl --fail-with-body --show-error https://orders.example.com/orders/42
```

The useful outcome is not a different set of YAML files. It is a public interface that stays stable while the platform team operates the entry point and the orders team ships the application independently.

**Key points**
- Choose the edge API for the ownership boundary and capabilities you need.
- Test both entry points with identical hostnames, paths, and certificate verification before moving DNS.
- Keep the old path available until live traffic confirms the cutover and rollback is no longer needed.
