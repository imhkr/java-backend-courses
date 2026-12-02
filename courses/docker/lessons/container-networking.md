# Container Networking

Your Spring Boot Orders app can read stock from Inventory when both run directly on your laptop. Orders listens on port `8080`, Inventory listens on `8081`, and Orders calls `http://localhost:8081`. Then you put each app in its own Docker container. The same URL stops working.

You publish both ports to see what changed. Now `curl` on your laptop can reach Inventory, but Orders still fails. The two callers disagree about what `localhost` means: it points back to the laptop for `curl` and back to the Orders container for Orders.

The fix is to give the two containers a shared network and let Orders call Inventory by name. Orders uses `http://inventory:8081`. Inventory no longer needs a port published on the laptop. Only Orders does, at `127.0.0.1:8088`.

You now have two paths to reason about. One takes a request from the laptop into Orders. The other takes a request from Orders to Inventory. Knowing which path is failing tells you where to look before you change a port or restart a process.

**Container networking is how Docker gives containers their own network environments and provides explicit paths between containers, the host, and external systems.**

## Choose Who Can Reach Which Port

Start with the caller. Your laptop needs to reach Orders. Orders needs to reach Inventory. No caller outside the Docker network needs to reach Inventory in this example. That gives you a design with one published port, not two.

A *listener* is a socket where a process accepts connections at an address and port. Inside Orders, the web server listens on port `8080`. Inside Inventory, it listens on `8081`. Each process binds to `0.0.0.0`, the IPv4 wildcard address, so it accepts connections addressed to any IPv4 interface in **its own** network environment. Binding the process to `0.0.0.0` does not publish a port on the host.

A *user-defined bridge network* is a network you create on one Docker engine. Its software bridge connects the containers attached to it. Docker also resolves container names and network aliases for peers on that network. A *network alias* is a name assigned to a container on a particular network. Here the container is named `inventory-v1`, and its alias on `order-net` is `inventory`.

A *published port* provides an entry point at a host address and port and forwards connections to a container port. The mapping `127.0.0.1:8088:8080` means host address `127.0.0.1`, host port `8088`, container port `8080`. The first two values are for the caller outside the bridge. Neither changes where Orders listens inside its container.

```mermaid
flowchart LR
    L["Laptop curl"] -->|127.0.0.1:8088| H["Published port"]
    H -->|container port 8080| O["Orders"]
    O -->|inventory:8081 on order-net| I["Inventory"]
```
1. **Laptop curl** connects to `127.0.0.1:8088`. That address refers to the laptop’s loopback interface, which sends traffic back to the same machine.
2. **Published port** forwards that connection to port `8080` in **Orders**. The host port can differ from the container port because the two belong to different network environments.
3. **Orders** calls **Inventory** at `inventory:8081` over `order-net`. The caller uses the alias and Inventory’s listener port, not a host port. Inventory does not need a published port for this path.

Use a user-defined bridge when the peers run on the same engine and need to find one another by name. Docker’s built-in network named `bridge` also connects containers on one engine, but it does not provide the automatic name resolution used in this lesson. For a process that needs no network access, a bridge is unnecessary: Docker’s `none` network leaves the container with loopback but no bridge connection.

The example uses Docker Engine 29 with Linux containers and the default IPv4 bridge behavior. On Docker Desktop, the Linux engine and bridge run in a virtual machine. The published port is still the way for the laptop to reach Orders; the container’s bridge address is not a portable laptop URL.

**Key points**
- A process binds a container port; Docker publishes a host port.
- Containers on the same user-defined bridge can use a name and the destination’s listener port.
- `localhost` refers to the caller’s own network environment.

## Wire the Java App to a Service

Build one Spring Boot image and run it in two roles. A Spring *profile* is a named condition for registering application components. The `orders` profile registers the controller that makes the outbound call; the `inventory` profile registers the controller that answers it. One image keeps the lab small. The important part is that the two roles run in separate processes and containers.

Use Java 25 and Maven 3.9 or later. Put this `pom.xml` at the project root. The Web MVC starter supplies the servlet web server and routing support. The REST client starter supplies the Boot-configured `RestClient.Builder` that Orders receives through its constructor.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>4.2.0</version>
  </parent>
  <groupId>com.example</groupId>
  <artifactId>network-demo</artifactId>
  <version>0.0.1</version>
  <properties>
    <java.version>25</java.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-restclient</artifactId>
    </dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin>
    </plugins>
  </build>
</project>
```

Place the next three files in `src/main/java/com/example/networking`. `NetworkDemoApplication.java` starts either role.

```java
package com.example.networking;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class NetworkDemoApplication {

    public static void main(String[] args) {
        SpringApplication.run(NetworkDemoApplication.class, args);
    }
}
```

`InventoryController.java` returns a fixed status for one stock-keeping unit, `SKU-42`. A fixed body makes it easy to tell whether you reached the intended service.

```java
package com.example.networking;

import org.springframework.context.annotation.Profile;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("inventory")
public class InventoryController {

    @GetMapping(value = "/stock/SKU-42", produces = MediaType.TEXT_PLAIN_VALUE)
    public String stockStatus() {
        return "in-stock";
    }
}
```

`OrdersController.java` builds a `RestClient` once and uses it for outbound HTTP calls. Its JDK HTTP client has a connection timeout, and the Spring request factory sets a read timeout. If the downstream call fails, Orders responds with `502 Bad Gateway` rather than pretending the item is out of stock.

```java
package com.example.networking;

import java.net.http.HttpClient;
import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

@RestController
@Profile("orders")
public class OrdersController {

    private final RestClient inventoryClient;

    public OrdersController(RestClient.Builder builder,
                            @Value("${inventory.url}") String inventoryUrl) {
        HttpClient httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(1))
                .build();
        var requests = new JdkClientHttpRequestFactory(httpClient);
        requests.setReadTimeout(Duration.ofSeconds(2));

        this.inventoryClient = builder
                .baseUrl(inventoryUrl) // Use the address reachable from Orders.
                .requestFactory(requests)
                .build();
    }

    @GetMapping(value = "/orders/check", produces = MediaType.TEXT_PLAIN_VALUE)
    public ResponseEntity<String> checkStock() {
        try {
            String stockStatus = inventoryClient.get()
                    .uri("/stock/SKU-42")
                    .retrieve()
                    .body(String.class);
            if (stockStatus == null) {
                return ResponseEntity.status(HttpStatus.BAD_GATEWAY)
                        .body("Inventory returned no stock status\n");
            }
            return ResponseEntity.ok("SKU-42: " + stockStatus + "\n");
        } catch (RestClientException exception) {
            return ResponseEntity.status(HttpStatus.BAD_GATEWAY)
                    .body("Inventory unavailable\n");
        }
    }
}
```

Place this configuration in `src/main/resources/application.yml`. Orders uses the default port, and the Inventory launch command overrides it with `SERVER_PORT`. The `INVENTORY_URL` override is useful when Orders runs somewhere with a different address for Inventory.

```yaml
server:
  address: "0.0.0.0" # Accept traffic on the container interface, not just loopback.
  port: 8080
inventory:
  url: "${INVENTORY_URL:http://inventory:8081}"
```

```mermaid
flowchart TD
    A["network-demo:1"] --> B["orders profile"]
    A --> C["inventory profile"]
    B --> D["Orders listens on 8080"]
    C --> E["Inventory listens on 8081"]
    D --> F["RestClient uses inventory:8081"]
```
1. **network-demo:1** contains both controllers. Each `docker run` starts a separate process from that image and selects a role with `SPRING_PROFILES_ACTIVE`.
2. With the **orders profile**, **Orders listens on 8080** because it uses the default `server.port`. Only this process registers `/orders/check`.
3. With the **inventory profile**, **Inventory listens on 8081** because its launch overrides `server.port`. Only this process registers `/stock/SKU-42`.
4. **RestClient uses inventory:8081** when Orders handles a stock check. That destination is independent of the port on which Orders accepts the incoming request.

Put this `Dockerfile` beside `pom.xml`. `EXPOSE` documents the image’s two possible listener ports. It creates neither a listener nor a host port mapping.

```Dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/network-demo-0.0.1.jar app.jar
EXPOSE 8080 8081
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

Build the image, create the network, and start the two roles. Run these commands against a local Docker engine so that the published loopback address is reachable from your laptop.

```bash
mvn package
docker build --tag network-demo:1 .
docker network create --driver bridge order-net

docker run --detach --name inventory-v1 \
  --network order-net --network-alias inventory \
  --env SPRING_PROFILES_ACTIVE=inventory --env SERVER_PORT=8081 \
  network-demo:1

docker run --detach --name orders \
  --network order-net --publish 127.0.0.1:8088:8080 \
  --env SPRING_PROFILES_ACTIVE=orders \
  network-demo:1

docker logs --tail 30 inventory-v1
docker logs --tail 30 orders
```

Wait for both application logs to show startup completion. A container ID from `docker run --detach` confirms the start request succeeded, not that the web server is ready. Once both apps are up, the request should return `SKU-42: in-stock`.

```bash
curl --fail --silent --show-error http://127.0.0.1:8088/orders/check
```

**Key points**
- Configure the downstream URL from the caller’s point of view.
- Give Inventory a network alias and publish only Orders.
- `EXPOSE` is image metadata; `--publish` creates the host entry point.

## Under the Hood

### What Docker Sets Up First

The `docker` CLI sends requests to the engine daemon, `dockerd`. On native Linux, `docker network create --driver bridge order-net` sets up a software bridge in the host kernel and allocates an IP range for the network. A software bridge passes Ethernet traffic between attached interfaces. Docker gives the bridge an address that serves as the default gateway for the containers on this network.

When `docker run --network order-net` starts a container, Docker attaches it to the bridge through a *virtual Ethernet pair*, or `veth` pair. Think of it as a cable with two software interfaces: packets entering one end emerge at the other. One end joins the bridge. The other sits in the container’s *network namespace*, a kernel boundary that gives the container its own interfaces, routes, and sockets. The container end typically appears as `eth0`. The namespace also gets its own loopback interface.

Docker assigns the container-side interface an address from the network’s range and sets routes for the bridge subnet and the default gateway. It records the container name and any aliases for that network. With a user-defined network, the container can query Docker’s embedded DNS resolver at `127.0.0.11`. DNS, the Domain Name System, translates a name into an address. Docker can answer `inventory` from the network’s registrations and forward queries it does not answer locally to upstream resolvers. A DNS answer gives Orders an address, not a port or a guarantee that Inventory is accepting requests.

Docker also configures the host-side forwarding path for `--publish`. Depending on the traffic path and daemon settings, that path can use destination address translation in the host kernel or a `docker-proxy` process that accepts and relays connections. Destination address translation rewrites the destination address and port on packets. Either way, `127.0.0.1:8088` is the host-side entry point and the Orders container address on port `8080` is the target. The port mapping does not create the target listener.

The Java processes do their own startup work. Boot selects the controllers for the active profile, constructs Orders’ `RestClient` as part of controller construction, and starts each embedded Tomcat web server on its configured address and port. Constructing the client does not call Inventory. In this Boot version, the servlet application context creates embedded Tomcat during its `onRefresh()` step, but the connectors are not started there. `WebServerStartStopLifecycle` starts the web server during `finishRefresh()`, after singleton creation. A network attachment can therefore exist before the Java listener does.

### What Happens on the First Request

TCP, the Transmission Control Protocol, gives HTTP an ordered stream of bytes between sockets. The trace below shows a request with no cached Inventory address and no reusable connection to Inventory. The **Published-port path** starts on the laptop. In the native Linux setup, the laptop is also the engine host. On Docker Desktop, the entry point is on the laptop outside the Linux VM, and Docker Desktop forwards traffic into the VM. The diagram shows the logical path, not a separate process for each hop.

```mermaid
sequenceDiagram
    participant C as Laptop curl
    participant H as Published-port path
    participant O as Orders
    participant D as Docker DNS
    participant I as Inventory
    C->>H: Connect to laptop loopback 127.0.0.1:8088
    H->>O: Direct traffic to container port 8080
    C->>H: GET /orders/check
    H->>O: Pass request traffic
    O->>D: Resolve inventory
    D-->>O: Return bridge address
    O->>I: Open TCP to port 8081
    O->>I: GET /stock/SKU-42
    I-->>O: 200 in-stock
    O-->>H: Return response traffic
    H-->>C: 200 with body SKU-42: in-stock
```
1. **Laptop curl** connects to the laptop’s `127.0.0.1:8088`. The **Published-port path** directs traffic to port `8080` in **Orders**, where Tomcat accepts it.
2. **Laptop curl** sends `GET /orders/check` over its connection. The **Published-port path** carries the request traffic to **Orders**. Spring MVC’s `DispatcherServlet` dispatches it to `OrdersController.checkStock()`.
3. **Orders** builds the downstream request from the configured base URL and the `/stock/SKU-42` path. `RestClient` uses `JdkClientHttpRequestFactory` to send it through `java.net.http.HttpClient`. With no cached address, resolving `inventory` reaches **Docker DNS**, which returns Inventory’s bridge address.
4. **Orders** opens a TCP connection to **Inventory** on port `8081`. Both addresses are on the same subnet. The Linux network stack can send traffic through the two virtual Ethernet connections and the bridge without using the host’s published-port mapping.
5. **Orders** sends `GET /stock/SKU-42` over the new connection. **Inventory** dispatches the request to `InventoryController.stockStatus()` and returns `200` with `in-stock`.
6. **Orders** converts the downstream body to a string and returns `200` with `SKU-42: in-stock`. The response follows the established **Published-port path** back to **Laptop curl**.

For the direct container-to-container hop, the IPv4 stack can use ARP, the Address Resolution Protocol, to discover the destination interface’s Ethernet address. The bridge learns which attached interface leads to which Ethernet address and uses that information to forward traffic. That is why adding a host port mapping does nothing to repair a failed direct connection from Orders to Inventory.

Traffic leaving the bridge subnet has a different path. On a default IPv4 bridge, the host can route outbound connections and normally rewrites their source addresses so replies can return through the host. This is called *masquerading*. It is why a container can often call an external service without having any ports published. An outgoing connection and an externally initiated incoming connection are different cases.

The Orders controller uses a synchronous client: the servlet worker handling `/orders/check` waits for the downstream operation even though the JDK HTTP client handles its I/O internally. A later request may reuse an existing connection, skipping both name resolution and a new TCP connection. If it needs a new connection, the JVM may still have a cached DNS answer. A stable alias gives the client a name to resolve; it does not force a lookup for every request.

### See It Yourself

Run these commands while both services are up. `docker network inspect` shows which containers are attached and their assigned addresses. `docker port` shows the published host address and port for Orders. These are different sets of data.

```bash
docker network inspect \
  --format '{{range .Containers}}{{println .Name .IPv4Address}}{{end}}' \
  order-net

docker port orders 8080/tcp

docker run --rm --network order-net busybox:1.37 \
  nslookup inventory 127.0.0.11

docker run --rm --network order-net busybox:1.37 \
  wget -q -O - http://inventory:8081/stock/SKU-42
```

Compare the DNS answer with the address listed next to `inventory-v1`. The final command starts a temporary peer and tests real HTTP on `8081`; it does not go through `8088`. A good DNS answer followed by a failed HTTP request tells you to check the listener, the port, and the application instead of immediately changing the alias.

**Key points**
- Docker sets up interfaces, routes, and name resolution separately from Tomcat startup.
- Same-bridge HTTP uses the destination container address and listener port, not the host mapping.
- DNS answers, open connections, and application responses are separate things to test.

## Diagnose Failures From the Caller's Side

The most useful symptom is whether the caller received an HTTP response. A `502` from this sample means you reached Orders, but the Inventory call raised a `RestClientException` or returned no stock-status body. With no HTTP response, you have not established that much. Orders may be unreachable, or it may still be waiting on Inventory when `curl` gives up.

```mermaid
flowchart TD
    A["Laptop curl"] --> B{"What came back?"}
    B -->|No HTTP response| C["Check Orders path first"]
    B -->|502| D["Probe Inventory from order-net"]
    B -->|200 with expected body| E["Both paths worked"]
    D -->|Fails| F["Check alias and Inventory listener"]
    D -->|Works| G["Check Orders client and timing"]
```
1. Start with **Laptop curl** and ask **What came back?** In this lab, distinguish no HTTP response from `502` and from `200` with the expected body.
2. With no HTTP response, **Check Orders path first**. Verify the host address and port, container state, and Tomcat startup. If that path works but the request hangs, look at the downstream wait next.
3. With `502`, **Probe Inventory from order-net**. That bypasses Orders’ client while keeping the probe on the same Docker network.
4. If the probe fails, **Check alias and Inventory listener**. Test DNS and HTTP separately so you can tell whether the name is missing or the resolved destination is not serving the expected route.
5. If the probe works, **Check Orders client and timing**. Look at its configured URL, cached addresses, and connection reuse. A fresh probe does not share the Orders JVM’s state.
6. With `200` and the expected body, **Both paths worked** for that request. A different response body or status needs its own investigation; this is a smoke test, not a capacity test.

### The Wrong Address or Port

The following two commands use the same network and destination port. Only the address changes. The first asks the temporary container to connect to itself, where nothing listens on `8081`. The second asks for Inventory. This is the same distinction Orders must make when you set `INVENTORY_URL`.

```bash
docker run --rm --network order-net busybox:1.37 \
  wget -O - http://127.0.0.1:8081/stock/SKU-42 # Wrong: probe's own loopback.

docker run --rm --network order-net busybox:1.37 \
  wget -O - http://inventory:8081/stock/SKU-42 # Right: Inventory's listener.
```

Do not substitute `inventory:8088`. Docker DNS resolves `inventory` to the Inventory container, and `8088` is a host port for **Orders**. Likewise, setting `SERVER_ADDRESS=127.0.0.1` in Inventory would make it accept only connections from inside its own network namespace. DNS could still resolve, but peers would not reach a listener on the container interface. Keep `SERVER_ADDRESS=0.0.0.0` for this design and control host reachability with the separate publish setting.

```bash
# Wrong for peer access: --env SERVER_ADDRESS=127.0.0.1
# Right for this lab:    --env SERVER_ADDRESS=0.0.0.0

# Wrong for laptop-only access: --publish 8088:8080
# Right for this lab:           --publish 127.0.0.1:8088:8080
docker port orders 8080/tcp
```

On a default engine configuration, omitting the host address publishes on all host addresses, not just loopback. That can put the service within reach of other machines, subject to the host’s network and firewall configuration. Check the actual mapping instead of inferring it from the Java bind address.

### Replacements and Load

Do not copy the address from `docker network inspect` into application configuration. A replacement container can get a different address; an old address can go to a different container. Keep the alias stable across replacements. Even then, an existing connection to the old container cannot migrate, and Orders may briefly use an old DNS answer. If failures appear after a replacement, compare a fresh network probe with what the long-running Orders process is doing.

Under load, a healthy bridge can carry traffic to an unhealthy service. If Inventory accepts connections but responds slowly, Orders workers spend more time waiting. With enough concurrent requests, available workers can run out and new requests can queue. The connection timeout in the example limits new connection attempts; it does not limit waits on an existing connection. The read timeout is also not a deadline for the whole incoming request.

Measure connection failures separately from slow downstream responses. Size timeouts against the caller’s request budget and bound how much concurrent work Orders sends to Inventory. Do not add immediate retries to every failure: when Inventory is already saturated, retries add work to the service that has the least capacity to do it. None of these measures requires publishing Inventory.

**Key points**
- Diagnose from the namespace of the failing caller, not just from the laptop.
- A stable name avoids hard-coded addresses but does not erase DNS caches or old connections.
- Slow downstream HTTP can exhaust Orders workers even when the Docker network is working.

## What Container Networking Is NOT

```mermaid
flowchart LR
    O["Orders on Engine A"] -->|HTTP| I["Inventory on Engine A"]
    P["Peer on Engine A"] -->|HTTP| I
    B["order-net on Engine B"]
```
1. **Orders on Engine A** can call **Inventory on Engine A** because both are on the same bridge and Inventory listens on its container interface.
2. **Peer on Engine A** represents another container attached to that bridge. It can also call **Inventory on Engine A** without any Inventory port published on the host.
3. **order-net on Engine B** is an independent bridge. The matching name does not create a link to either container on Engine A.

### Not a Requirement to Publish Every Port

Port `8081` is available to peers on `order-net`, whether or not it appears in a `--publish` flag. Publishing it would add a path that none of the expected callers need. Conversely, publishing a port cannot make a Java process listen on it. Inspect the host mapping and test the container listener as separate checks.

### Not Application Authorization

Network membership constrains which paths exist. It does not tell Inventory whether a request came from a caller allowed to read stock. In the lab, the temporary BusyBox peer can read stock just like Orders. Attach only containers that need the path, and require application credentials wherever callers must be distinguished. Not publishing Inventory also does not make it inaccessible to the Linux engine host or to someone who can attach containers to the network.

### Not a Multi-Host Network

The bridge and its name registrations belong to one Docker engine. If Orders and Inventory move to separate engines, creating `order-net` on both does not join them. Use a network and service discovery mechanism provided by the deployment environment. Keep the base URL configurable so the Java code does not depend on how the local bridge is implemented.

**Key points**
- An unpublished port can still be reachable on its bridge.
- A network alias identifies a destination, not an authorized caller.
- A user-defined bridge is local to one engine.

## Putting It All Together

The working setup has two addresses worth keeping: `http://127.0.0.1:8088` for callers on the laptop and `http://inventory:8081` for Orders. Write those addresses next to their callers in your run instructions. A list of port numbers alone will not tell the next developer which one to use.

```mermaid
flowchart LR
    A["Inspect attachment"] --> B["Resolve inventory"]
    B --> C["Probe Inventory HTTP"]
    C --> D["Probe Orders from laptop"]
    D --> E["Compare status and body"]
```
1. **Inspect attachment** to verify that `orders` and `inventory-v1` are both on `order-net`. If a container is missing, a name or port change will not repair its network attachment.
2. **Resolve inventory** from a peer on `order-net` so you verify the alias in the network where Orders uses it.
3. **Probe Inventory HTTP** on port `8081` to verify that DNS leads to a listening process serving the expected route.
4. **Probe Orders from laptop** at `127.0.0.1:8088` to exercise host forwarding and the Orders listener.
5. **Compare status and body** with `200` and `SKU-42: in-stock`. This expected body confirms that the Orders route completed the downstream call, not just that one port accepted a connection.

Now stop Inventory while leaving Orders and the host port mapping in place. The same laptop request should receive `502` once Orders detects the failed downstream call. Start Inventory, wait for its application startup to complete, and run the request again. You have changed the downstream path without changing the host path. That is the distinction to remember when the service fails outside the lab.

```bash
docker stop inventory-v1
curl --include --max-time 10 http://127.0.0.1:8088/orders/check

docker start inventory-v1
docker logs --tail 30 inventory-v1
# After Inventory starts, check for 200 and SKU-42: in-stock.
curl --include --max-time 10 http://127.0.0.1:8088/orders/check
```

When you finish, remove the containers before removing their bridge.

```bash
docker stop orders inventory-v1
docker rm orders inventory-v1
docker network rm order-net
```

**Key points**
- Record the caller, destination name or address, and listener port for every required path.
- Verify peer HTTP before treating an end-to-end failure as a publishing problem.
- Publish the entry point callers need and leave internal traffic on the bridge.
