# Spring Cloud on Kubernetes

The orders team moves its Java service onto Kubernetes. It keeps Eureka for finding inventory and Spring Cloud Config Server for loading one setting: how long orders should wait for an inventory response. The first deployment works, but the team now has three places to look when an inventory call fails: Kubernetes, Eureka, and the orders process.

Then an inventory rollout exposes a gap. Kubernetes has stopped sending new traffic to an old inventory instance, but orders still has that instance in its discovery list. The team has two systems answering the same question: which inventory instances should receive traffic?

The team removes that duplicate decision. Orders calls a Kubernetes Service, a named network address that routes traffic to eligible backends. It loads its inventory timeout from a ConfigMap, a Kubernetes object for non-secret settings, and makes configuration changes take effect through a controlled restart.

One integration remains useful for a different workload: a dispatcher that must choose a particular inventory instance rather than call any healthy one. That workload reads Kubernetes discovery data directly. Orders does not get those permissions just because it runs in the same cluster.

**Spring Cloud on Kubernetes is a set of integrations that let Spring applications read Kubernetes configuration and discovery data when Kubernetes networking and startup configuration alone are not enough.**

## Choose Who Picks the Backend

Start with the question your code needs answered: “Can any ready inventory instance handle this request?” If the answer is yes, call a regular Kubernetes Service. If the answer is no, be specific about what the caller needs to know. “Get me an instance whose routing metadata identifies the same warehouse” is a different requirement from “Get me a healthy instance.”

A Pod is the Kubernetes unit that runs your application containers and gives them a shared network identity. A Deployment maintains a desired number of Pods and replaces them when you change their template. Pod IP addresses can change as Pods are replaced. A regular Service gives callers a stable virtual IP called a **ClusterIP**, and a stable DNS name, so callers need neither the Pod IPs nor a copy of the list of Pods.

An EndpointSlice is a Kubernetes API object that holds a subset of a Service’s backends and their conditions. A readiness probe is a recurring check that tells Kubernetes whether a container is ready to receive traffic. For the regular Service used here, the cluster network normally routes new connections to ready backends. You define readiness; Kubernetes uses the resulting signal. Neither one knows whether a particular request will finish before its deadline.

Client-side discovery moves backend selection into the caller. Spring Cloud’s `DiscoveryClient` exposes discovered instances as `ServiceInstance` objects. Spring Cloud LoadBalancer can use an instance list to pick a target for an HTTP request. That is an alternative to calling the Service address, not a required layer on top of it.

```mermaid
flowchart TD
    Need["Can any ready instance answer?"]
    Service["Call the Service address"]
    Rule["Does the caller have an instance rule?"]
    Discover["Discover and select an instance"]
    Contract["Fix the service contract"]
    Need -->|Yes| Service
    Need -->|No| Rule
    Rule -->|Yes| Discover
    Rule -->|No| Contract
```

1. **Can any ready instance answer?** asks whether replicas are interchangeable for this operation, not whether every replica has the same IP or node.
2. The **Yes** branch reaches **Call the Service address**. The caller gives up control over which instance serves each connection and avoids maintaining an instance list.
3. The **No** branch reaches **Does the caller have an instance rule?** An explicit rule might require an instance serving a named warehouse.
4. The rule’s **Yes** branch reaches **Discover and select an instance**. The caller needs metadata, selection logic, and a policy for what to do when no instance qualifies.
5. The rule’s **No** branch reaches **Fix the service contract**. If a request succeeds or fails depending on which interchangeable replica happens to receive it, adding discovery does not explain or repair that difference.

For orders, use the Service. Keep inventory behind its own API and let it decide which warehouse has stock. A separate dispatcher may have a legitimate placement requirement, but it should pay the operational cost of that requirement itself.

**Key points**
- Use a regular Kubernetes Service when any ready backend can answer.
- Use client-side selection only when the caller can state its instance-selection rule.
- A stable address prevents callers from depending on Pod IPs; it does not guarantee a successful request.

## Deploy Orders Without API Access

The example has two small workloads. Inventory answers `GET /stock` with a sample quantity. Orders exposes `GET /availability`, calls inventory with a synchronous `RestClient`, and returns that quantity. Both images use the MVC and Actuator starters, `spring-boot-starter-webmvc` and `spring-boot-starter-actuator`. The orders image also uses `spring-boot-starter-restclient`. Build each entry point as a separate executable application.

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class InventoryApplication {
    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }

    @GetMapping("/stock")
    public int stock() {
        return 12;
    }
}
```

In orders, `InventorySettings` binds external configuration into a typed record. The request factory applies a limit to establishing a connection and a separate limit to reading from it. Those limits are not an end-to-end deadline. The handler turns an unavailable upstream or an empty response into a `503`, rather than reporting zero stock and confusing an outage with a business result.

```java
package com.example.orders;

import java.net.URI;
import java.time.Duration;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.http.HttpStatus;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;
import org.springframework.web.server.ResponseStatusException;

@SpringBootApplication
@EnableConfigurationProperties(InventorySettings.class)
public class OrdersApplication {
    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @Bean
    RestClient inventoryClient(RestClient.Builder builder, InventorySettings settings) {
        var requestFactory = new SimpleClientHttpRequestFactory();
        requestFactory.setConnectTimeout(Duration.ofMillis(250));
        requestFactory.setReadTimeout(settings.readTimeout());

        return builder
                .baseUrl(settings.baseUrl().toString())
                .requestFactory(requestFactory)
                .build();
    }
}

@ConfigurationProperties("inventory")
record InventorySettings(URI baseUrl, Duration readTimeout) {
}

@RestController
class AvailabilityController {
    private final RestClient inventoryClient;

    AvailabilityController(RestClient inventoryClient) {
        this.inventoryClient = inventoryClient;
    }

    @GetMapping("/availability")
    int availability() {
        Integer quantity;
        try {
            quantity = inventoryClient.get()
                    .uri("/stock")
                    .retrieve()
                    .body(Integer.class);
        } catch (RestClientException exception) {
            throw new ResponseStatusException(
                    HttpStatus.SERVICE_UNAVAILABLE, "Inventory unavailable", exception);
        }

        if (quantity == null) {
            throw new ResponseStatusException(
                    HttpStatus.SERVICE_UNAVAILABLE, "Inventory returned no quantity");
        }
        return quantity;
    }
}
```

Include this `application.yml` in both images. Actuator provides separate health endpoints for **liveness**, meaning the process should remain running, and **readiness**, meaning the instance should receive traffic. The sample readiness group does not check inventory. An inventory outage should not take every orders Pod out of service; those Pods can still report the upstream failure and, in a real application, serve routes that do not need inventory.

```yaml
server:
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
management:
  endpoint:
    health:
      probes:
        enabled: true
```

Apply the following `kubernetes.yml` to a namespace named `shop`. The `:1.0.0` image tags stand for the two images you build and publish; replace the registry paths with ones your cluster can pull. The labels on the Service selectors must match the labels on the corresponding Pod templates. The ConfigMap is mounted as a directory, and `SPRING_CONFIG_ADDITIONAL_LOCATION` tells Boot to read configuration from that directory as well as its defaults. The trailing slash identifies a directory. The location is not marked optional: missing mounted configuration should fail deployment rather than silently point orders somewhere else.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: orders-config-v1
immutable: true
data:
  application.yml: |
    inventory:
      base-url: http://inventory:8080
      read-timeout: 500ms
---
apiVersion: v1
kind: Service
metadata:
  name: inventory
spec:
  selector:
    app: inventory
  ports:
    - name: http
      port: 8080
      targetPort: http
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: inventory
spec:
  replicas: 2
  selector:
    matchLabels:
      app: inventory
  template:
    metadata:
      labels:
        app: inventory
    spec:
      automountServiceAccountToken: false
      containers:
        - name: inventory
          image: registry.example.com/shop/inventory:1.0.0
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: http
---
apiVersion: v1
kind: Service
metadata:
  name: orders
spec:
  selector:
    app: orders
  ports:
    - name: http
      port: 8080
      targetPort: http
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders
spec:
  replicas: 2
  minReadySeconds: 5
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  selector:
    matchLabels:
      app: orders
  template:
    metadata:
      labels:
        app: orders
    spec:
      automountServiceAccountToken: false
      terminationGracePeriodSeconds: 40
      containers:
        - name: orders
          image: registry.example.com/shop/orders:1.0.0
          ports:
            - name: http
              containerPort: 8080
          env:
            - name: SPRING_CONFIG_ADDITIONAL_LOCATION
              value: file:/etc/orders/
          volumeMounts:
            - name: orders-config
              mountPath: /etc/orders
              readOnly: true
          startupProbe:
            httpGet:
              path: /actuator/health/liveness
              port: http
            periodSeconds: 5
            failureThreshold: 30
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: http
            periodSeconds: 5
          livenessProbe:
            httpGet:
              path: /actuator/health/liveness
              port: http
            periodSeconds: 10
      volumes:
        - name: orders-config
          configMap:
            name: orders-config-v1
```

A startup probe gives a process time to come up before readiness and liveness probes take over. Here, 30 failed attempts at five-second intervals allow roughly 150 seconds for startup. If startup exceeds that allowance, the kubelet, the agent managing Pods on the node, restarts the container. For a previously ready Pod in this example, three consecutive readiness-probe failures make the Pod unready without restarting the container. Normal Service forwarding updates asynchronously. Repeated liveness failures trigger a restart. The inventory Deployment omits the startup and liveness probes to keep the example small; it still needs its readiness check.

```mermaid
flowchart LR
    Map["orders-config-v1"]
    File["Mounted application.yml"]
    Orders["Orders process"]
    Service["Inventory Service"]
    Inventory["Ready inventory Pod"]
    Map --> File
    File --> Orders
    Orders --> Service
    Service --> Inventory
```

1. **orders-config-v1** supplies the `application.yml` key. The volume places it in **Mounted application.yml**, at `/etc/orders/application.yml`, before the container starts.
2. **Mounted application.yml** provides the base URL and timeout to **Orders process** as Boot builds its configuration and creates the HTTP client.
3. **Orders process** sends `GET /stock` to **Inventory Service**, using the configured `http://inventory:8080` address.
4. **Inventory Service** directs the connection to a **Ready inventory Pod**, which executes the request. Orders never lists inventory Pods.

A ServiceAccount represents the workload’s identity to the Kubernetes API. Disabling automatic token mounting removes the default API credential from these containers. The node can still mount the ConfigMap, and orders can still resolve and connect to inventory. Neither operation requires orders to authenticate to the Kubernetes API.

**Key points**
- Bind settings once and deploy the configuration with the Pod template.
- Keep readiness, liveness, and startup checks separate because failure has different consequences for each.
- Service DNS and mounted ConfigMaps do not require an application API token.

## Under the Hood

There are two timelines: preparing orders to make a call and delivering the call once the process is ready. They overlap across Pods, but for one orders process the configuration is read before its controller can serve traffic. Knowing that boundary tells you whether to inspect startup, name resolution, network forwarding, or the application on the other end.

At startup, the node prepares `/etc/orders` from the ConfigMap. In the JVM, `SpringApplication` prepares the environment. Boot’s `ConfigDataEnvironmentPostProcessor` processes configuration locations, including the directory specified by `SPRING_CONFIG_ADDITIONAL_LOCATION`. Configuration values become property sources in the Spring `Environment`. Boot’s `Binder` uses those values to create the `InventorySettings` record, converting `500ms` to a `Duration`. The `inventoryClient` bean method then builds the `RestClient` with those settings. Nothing in that sequence looks up inventory instances or starts a configuration watcher.

Boot creates the embedded Tomcat server during context refresh, but its HTTP port does not open at that point. The servlet application context removes the connectors during server creation and starts the server through `WebServerStartStopLifecycle` during `finishRefresh()`, after singleton beans have been built. The startup probe can then reach the liveness endpoint. When the readiness endpoint responds successfully and the kubelet reports the Pod ready, the cluster can include it in normal orders traffic. A listening socket and a ready Pod are two different milestones.

Kubernetes builds and updates its view of inventory independently of orders startup and outbound calls. An outbound call can arrive before a usable backend has been published or before forwarding rules have caught up. The EndpointSlice controller reconciles the `inventory` Service selector against matching Pods and writes their addresses, ports, and conditions to EndpointSlice objects. **Reconciliation** means repeatedly bringing observed state in line with the declared state. This is asynchronous: the EndpointSlice update, the node’s forwarding update, and a client’s next connection are not one transaction.

```mermaid
sequenceDiagram
    participant C as Controller
    participant R as RestClient
    participant D as DNS
    participant S as Service IP
    participant I as Inventory Pod
    C->>R: Request GET /stock
    opt No usable connection to reuse
        opt Fresh DNS lookup needed
            R->>D: Resolve inventory
            D-->>R: Return ClusterIP
        end
        R->>S: Open TCP connection to ClusterIP
        S->>I: Forward connection to eligible backend
    end
    R->>I: Send GET /stock over the Service-routed connection
    I-->>R: Return HTTP response over the same connection
    R-->>C: Return decoded quantity
```

1. **Controller** calls **RestClient** with `GET /stock`. The client combines the relative path with the previously configured base URL.
2. **RestClient**, through its HTTP transport and the JVM resolver, asks **DNS** to resolve `inventory` if it needs a new lookup. The Pod’s DNS search configuration expands that short name within its namespace.
3. **DNS** returns the **ClusterIP** of the regular inventory Service to the resolver. The answer is the Service address, not a list of ready Pod addresses.
4. **RestClient** opens a TCP connection to **Service IP** when it has no usable connection to reuse. The Service IP represents a virtual address implemented by the cluster network, not a Java process accepting HTTP.
5. **Service IP** stands for the forwarding rules that send the connection to a ready **Inventory Pod**. The selected backend normally stays the same for the life of that connection.
6. **Inventory Pod** runs its controller and sends the HTTP response back over the connection to **RestClient**.
7. **RestClient** decodes the response body into an `Integer` and returns it to **Controller**. A transport failure or a rejected upstream status takes the error path instead.

More concretely, `RestClient` uses a `ClientHttpRequestFactory` to create its request. This example’s `SimpleClientHttpRequestFactory` uses the JDK’s `HttpURLConnection`. The servlet request thread stays occupied while the outbound call waits. On a successful response, Spring applies an HTTP message converter to the response body. There is no Spring Cloud LoadBalancer callback, `DiscoveryClient` call, or Kubernetes API request on that path.

In a cluster using `kube-proxy` for Service forwarding, each node’s proxy watches Service and EndpointSlice changes and programs the node’s forwarding rules. Those rules map the virtual address and port to a backend. Other cluster networks implement that same Service contract differently. The important invariant for this example is that backend choice is made by the network for a connection, not by the Spring controller for each HTTP request. If the HTTP transport reuses a connection, the next request may go to the same Pod without a DNS query or a new backend choice.

Client-side discovery changes that last boundary. The Spring Cloud `DiscoveryClient` interface returns a `List<ServiceInstance>` for a service ID. A Kubernetes-backed implementation can read API data using the caller’s workload identity, and a caller that integrates Spring Cloud LoadBalancer can use a `ServiceInstanceListSupplier` as the source of candidates. With a `RestClient.Builder` marked `@LoadBalanced`, the load-balancer integration treats the URI host as a service ID, chooses an instance, and rewrites the request target from the selected instance. Without that integration, `inventory` is a normal DNS hostname. The same-looking URL can therefore describe two different network paths depending on how the client was built.

### See It Yourself

Watch inventory’s EndpointSlices in one terminal. In another, restart the inventory Deployment and wait for the rollout. Inspect the slice descriptions if you need to match addresses to readiness and termination conditions. These commands use your operator credentials, not the orders Pod’s identity.

```bash
kubectl -n shop get endpointslices \
  -l kubernetes.io/service-name=inventory -w
```

```bash
kubectl -n shop rollout restart deployment/inventory
kubectl -n shop rollout status deployment/inventory
kubectl -n shop describe endpointslices \
  -l kubernetes.io/service-name=inventory
```

To watch the Java half locally, set a breakpoint in `SimpleClientHttpRequestFactory.createRequest` in the orders process and invoke `/availability`. Inspect the URI and the thread at the breakpoint. The URI still names `inventory`; it does not contain a selected Pod IP. Comparing that breakpoint with the EndpointSlice watch shows why replacing a backend does not require rebuilding the client.

**Key points**
- Boot loads the mounted settings and constructs the client before the server accepts requests.
- EndpointSlices describe backends; the cluster network uses them to route Service connections.
- A normal `RestClient` treats `inventory` as DNS; a load-balanced builder can treat it as a service ID.

## Operate Rollouts and Configuration Changes

The tempting way to change the timeout is to edit a mutable ConfigMap in place. The volume update and the Spring configuration update are different events. A mounted file may be updated by Kubernetes, but Boot does not reread it just because its bytes changed. In this example, the already-built request factory still holds the timeout it got at startup.

```bash
# Wrong: editing a mutable ConfigMap does not rebuild a running RestClient.
kubectl -n shop edit configmap orders-config
```

For this service, a timeout change should behave like a code change: identify exactly which configuration each Pod uses, observe the rollout, and retain the previous version for rollback. Create a new immutable ConfigMap and change the reference in the Deployment’s Pod template. Old Pods keep their previous configuration. New Pods start with the new one. During that transition, both values can be in use.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: orders-config-v2
immutable: true
data:
  application.yml: |
    inventory:
      base-url: http://inventory:8080
      read-timeout: 700ms
```

```bash
kubectl -n shop apply -f orders-config-v2.yml

# Right: changing the Pod template starts Pods that bind the new values.
kubectl -n shop patch deployment orders --type=strategic --patch '
spec:
  template:
    spec:
      volumes:
        - name: orders-config
          configMap:
            name: orders-config-v2
'

kubectl -n shop rollout status deployment/orders
```

The patch shows the one field that matters. In a repository-managed deployment, make that same reference change in the source manifest and apply it through the delivery system. Otherwise, the next deployment can restore `orders-config-v1` and undo the change without anyone editing the timeout.

```mermaid
flowchart TD
    New["Create orders-config-v2"]
    Change["Change the Pod template"]
    Start["Start a v2-config Pod"]
    Ready["Pod ready long enough?"]
    Wait["Keep old capacity and investigate"]
    Replace["Replace an old Pod"]
    New --> Change
    Change --> Start
    Start --> Ready
    Ready -->|No| Wait
    Ready -->|Yes| Replace
```

1. **Create orders-config-v2** adds a new object without changing the configuration used by existing Pods.
2. **Change the Pod template** points the Deployment at that object, giving the Deployment a new desired revision.
3. **Start a v2-config Pod** uses the one extra slot allowed by `maxSurge: 1`. That Pod reads `700ms` at startup.
4. **Pod ready long enough?** checks whether readiness has held for the configured `minReadySeconds` so the Deployment can count the Pod as available.
5. The **No** branch reaches **Keep old capacity and investigate**. With `maxUnavailable: 0`, the rollout should not deliberately scale down old capacity to make progress while the replacement is unavailable. Check events, startup logs, probe results, and scheduling capacity.
6. The **Yes** branch reaches **Replace an old Pod**. The Deployment can scale down an old replica and repeat the process until the desired replicas use the new template.

If the surge Pod cannot schedule, the rollout can stall while the healthy old replicas continue serving. The rollout strategy neither reserves scheduler capacity nor protects against independent failures of those replicas. When an old Pod begins terminating, Kubernetes marks its endpoint as terminating and not ready for regular traffic. The node also begins container shutdown. Forwarding updates and process shutdown proceed independently, and existing connections do not migrate. Leave time for Spring’s graceful shutdown inside the Pod’s grace period, and expect occasional connection failures around replacement. `timeout-per-shutdown-phase` is a per-phase budget, not a promise that the entire process exits within 20 seconds.

The timeout itself affects capacity. In this synchronous example, slow inventory reads hold orders request threads longer. At the same arrival rate, changing the read timeout from `500ms` to `700ms` can increase the number of requests waiting at once. Retrying immediately makes more work arrive at the same slow dependency. Before raising a timeout, check whether calls are failing while connecting or while waiting for a response, and compare that wait against the caller’s own deadline.

If you need a live setting change without a rollout, design that path explicitly: decide who receives a change signal, how new values are validated, which objects must be recreated, and what happens when Pods disagree. A refresh that updates a property source but leaves a prebuilt HTTP client untouched has not changed this application’s behavior.

**Key points**
- Changing a ConfigMap object is not the same as changing an existing Java object.
- Version configuration and change the Pod template when you want a traceable rollout.
- Allow for scheduler capacity, propagation delay, and in-flight requests during replacement.
- Treat timeouts as capacity settings, not just user-facing wait limits.

## What Spring Cloud on Kubernetes Is NOT

```mermaid
flowchart LR
    Need["Orders needs three guarantees"]
    Address["Stable inventory address"]
    Behavior["Controlled settings changes"]
    Access["Limited workload permissions"]
    Need --> Address
    Need --> Behavior
    Need --> Access
```

1. **Orders needs three guarantees** separates reachability, configuration behavior, and authority. Verifying one does not establish the others.
2. **Stable inventory address** comes from calling the inventory Service instead of binding orders to a Pod.
3. **Controlled settings changes** come from versioned configuration and a rollout, not from assuming the running process will see an edit.
4. **Limited workload permissions** means orders has no API token by default and a different workload gets only the access its discovery mechanism requires.

### Not a Requirement for Service DNS

Do not make a normal Service call depend on an instance-discovery lookup. The wrong design has orders select a Pod and call its IP when orders does not care which Pod it reaches. That adds a second readiness and freshness problem. The right design keeps `http://inventory:8080` on an ordinary client and lets the Service do the routing. If inventory is in a different namespace, qualify the name, for example `inventory.warehouse`, rather than expecting the short name to search every namespace.

### Not an Automatic Configuration Refresh

Neither mounting a ConfigMap nor adding an integration makes every application object live-update. Ask where the value is copied. Here the timeout is copied into a request factory at bean construction. A reload design would need to replace or reconfigure the client used by the controller, not just show a new value in the environment. When a restart is cheap and a mixed-version interval is acceptable, a rollout is easier to test and reverse.

### Not Permission to Read the Cluster

Kubernetes role-based access control, or RBAC, grants API verbs such as `list` on named resource types within a scope. Discovery is not a reason to let orders list Secrets or read resources across all namespaces. If a dispatcher needs a Kubernetes-backed `DiscoveryClient`, give it its own ServiceAccount and grant only the namespaced resources and verbs used by the selected implementation. A watch is a long-lived stream of resource changes. Only grant `watch` if the implementation uses it. Check the actual identity and scope with operator credentials that permit impersonation:

```bash
kubectl auth can-i list secrets \
  --as=system:serviceaccount:shop:orders-dispatcher -n shop
```

A permission check tests API authorization, not whether the dispatcher has a mounted credential or can reach the API server. Test those separately when diagnosing an integration. Keep ordinary orders on the token-free deployment even if the dispatcher needs an API client.

**Key points**
- Kubernetes Service DNS works without Spring Cloud discovery.
- A new configuration value matters only when the object using it observes the change.
- Grant API permissions to the workload that actually makes API calls.

## Putting It All Together

Deploy the simple path first. Before changing the timeout or adding discovery, prove that orders can start using a mounted file, that Kubernetes can route to inventory, and that the business endpoint returns the expected quantity. You need the namespace, the two published images, cluster access, and a local `curl`.

```bash
kubectl create namespace shop
kubectl -n shop apply -f kubernetes.yml
kubectl -n shop rollout status deployment/inventory
kubectl -n shop rollout status deployment/orders
kubectl -n shop port-forward service/orders 8080:8080
```

In a second terminal, call the orders endpoint. Port forwarding is a way to reach one orders Pod for this check; it does not exercise production ingress or prove that traffic is distributed evenly across orders replicas. The outbound call from that Pod still uses the inventory Service.

```bash
curl --fail --show-error --silent http://localhost:8080/availability
```

That request should return `12`. Keep the request running periodically while replacing inventory Pods, and record any failed calls rather than assuming stable naming prevents them. If the orders Pod used by port forwarding is replaced, reconnect the port forward before treating a local connection failure as an application failure.

```mermaid
flowchart LR
    Deploy["Deploy the Service path"]
    Smoke["Check availability"]
    Replace["Replace inventory Pods"]
    Config["Roll out orders-config-v2"]
    Decide["Revisit instance selection"]
    Deploy --> Smoke
    Smoke --> Replace
    Replace --> Config
    Config --> Decide
```

1. **Deploy the Service path** puts both applications in `shop`. Orders uses mounted configuration and has no automatically mounted API token.
2. **Check availability** calls orders and verifies that the real inventory response reaches the caller.
3. **Replace inventory Pods** tests whether the unchanged inventory name keeps working as EndpointSlices and forwarding rules converge. Track connection failures separately from wrong business responses.
4. **Roll out orders-config-v2** replaces orders Pods with instances that bind the new timeout. Confirm the mounted reference in the Deployment and wait for the rollout to complete.
5. **Revisit instance selection** asks whether an observed requirement still needs direct discovery. Only add it if Service routing is insufficient for a rule you can test.

If the configuration change makes behavior worse, keep the old immutable ConfigMap available and restore the previous Pod template. For the exercise, when the config change is the latest Deployment revision, `kubectl -n shop rollout undo deployment/orders` restores the previous reference. In a delivery system that reconciles manifests from source control, revert the source change too, or the controller can reapply it.

The end state is deliberately small. Kubernetes owns backend eligibility and the stable network address. Boot owns startup binding and the client it builds. Orders owns the meaning of an inventory failure. Bring in Spring Cloud on Kubernetes when you can name a responsibility the application cannot meet through those three boundaries alone.

**Key points**
- Verify the Java request path, backend replacement, and configuration rollout separately.
- Keep old immutable configuration objects for the revisions you intend to roll back to.
- Add direct discovery when instance identity matters, not merely because the app runs on Kubernetes.
