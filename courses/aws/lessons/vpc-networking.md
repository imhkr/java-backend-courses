# VPC Networking

On your laptop, the Orders Java service can open a connection to PostgreSQL and reach Amazon S3, AWS’s object storage service. On its first deployment to Amazon EC2, AWS’s virtual machine service, both calls time out. The same application build worked ten minutes earlier.

The EC2 instance and the database each have a private IP address, an address that is not directly reachable from the public internet. That gives each machine an address to send packets to. It does not tell AWS which connections to allow or where to send traffic bound for S3.

You put the application and database in separate subnets, which are slices of the network’s address space. You allow the Orders instance to connect to the database on port `5432`. Then you give the application subnet a path to S3 that does not also give it a path to every public website.

Orders can now reach both dependencies without giving either machine a public IP address. You did not change the timeout or add a retry. You fixed the path and the permissions for each connection.

**An Amazon Virtual Private Cloud (VPC) is a network you define within one AWS Region, with address ranges, routes that direct traffic, and rules that control which connections are allowed.**

## Draw the Network First

Start with two questions: what address will Orders connect to, and what should be allowed to connect to that address? Answer them separately for PostgreSQL and S3. Drawing a box around both dependencies will not answer either question.

A **Region** is a geographic area where AWS operates infrastructure. An **Availability Zone** is an isolated infrastructure location within a Region. A VPC spans the Availability Zones in its Region, but each subnet belongs to one Zone. This lab puts the application and database in one Zone to keep the first packet trace simple; that is not a production availability design.

Use `10.42.0.0/16` as the VPC’s IPv4 address range. This notation is called **Classless Inter-Domain Routing**, or CIDR. The `/16` says the first 16 bits identify the network. A `/24` fixes 24 bits, so it describes a smaller range inside it. The app subnet uses `10.42.10.0/24`, and the database subnet uses `10.42.20.0/24`. Reserve `10.42.0.0/24` for an optional egress subnet. **Egress** means traffic leaving a network or interface.

```mermaid
flowchart TD
    REGION["Region"] --> VPC["Orders VPC"]
    VPC --> APP["App subnet"]
    VPC --> DB["Database subnet"]
    VPC --> OUT["Optional egress subnet"]
```

1. The **Region** contains the **Orders VPC**, which owns the `10.42.0.0/16` address range.
2. The **Orders VPC** contains the **App subnet**. The Orders instance has a private address here, `10.42.10.25` in the examples.
3. The **Orders VPC** also contains the **Database subnet**. The PostgreSQL host has a different private address, `10.42.20.15` in the examples.
4. The **Optional egress subnet** is reserved for equipment that needs a path to the public internet. The initial lab does not need it.

A **route table** maps a destination address range to a target. Each subnet uses one route table at a time. You can associate a table explicitly; otherwise the subnet uses the VPC’s main route table. Explicitly associate the app and database tables for this lab so you can inspect and change one without accidentally changing the other.

Both tables start with a `local` route for `10.42.0.0/16`. That route gives packets a path between the two subnets without passing through the internet. For the routes in this lab, AWS selects the most specific match for the destination IP address. For example, `10.42.0.0/16` matches the database more specifically than `0.0.0.0/0`, the IPv4 default route.

An **internet gateway** is a VPC attachment that provides a path between the VPC and the internet. For this lesson, a **public subnet** has a direct IPv4 default route to an internet gateway. A **private subnet** does not have that direct route. A public subnet’s route does not, by itself, give an EC2 instance a public address or allow inbound connections. Keep the app and database subnets private.

An **elastic network interface**, or ENI, is the virtual network interface that carries an EC2 instance’s private addresses. A **security group** is an allow-list attached to an interface. Give the Orders interface an app security group and the PostgreSQL interface a database security group. On the database group, allow inbound TCP `5432` from the app group. TCP is the transport protocol that establishes and maintains the connection. On the app group, allow outbound traffic to the database on that port and allow outbound HTTPS, the encrypted form of HTTP, for the S3 check. For the initial lab, you can leave the app group’s default outbound rule in place to isolate route changes from rule changes.

**Key points**
- A VPC belongs to one Region; a subnet belongs to one Availability Zone.
- A route supplies a path. A security group allows traffic to use that path.
- The `local` route connects the app and database subnets without internet access.
- A public subnet does not automatically make its instances reachable from the internet.

## Run a Check from Orders

Run the first check from the Orders instance, not from your laptop or from a public jump host. Those machines have different routes, interfaces, and security groups. Their success cannot prove that Orders has the same access.

Use a small Spring Boot application that runs two checks and opens no server port. The first opens a TCP socket to PostgreSQL without sending credentials or SQL. The second sends an unsigned HTTPS `HEAD` request to an S3 bucket’s regional address. An HTTP response proves that the request reached an HTTP responder over the encrypted connection. It does not prove that the application can read an object.

Create `pom.xml` for a Java 25 build:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>orders-network-check</artifactId>
    <version>1.0.0</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter</artifactId>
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

Put the dependency addresses in `src/main/resources/application.yml`. Use an existing lab bucket in the same Region as the VPC, with a name that contains no dots. That keeps the bucket hostname compatible with the service’s TLS certificate. **Transport Layer Security**, or TLS, encrypts the connection and lets the client verify the server’s identity.

```yaml
spring:
  main:
    web-application-type: none
orders:
  network:
    database-host: "${ORDERS_DB_HOST}"
    database-port: 5432
    s3-url: "https://${ORDERS_BUCKET}.s3.${AWS_REGION}.amazonaws.com/"
```

Put the application and its runner in `src/main/java/com/example/vpc/OrdersConnectivityApplication.java`. The runner receives its settings through its constructor. Changing the database hostname does not require rebuilding the application.

```java
package com.example.vpc;

import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.stereotype.Component;

@SpringBootApplication
public class OrdersConnectivityApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersConnectivityApplication.class, args);
    }
}

@Component
final class OrdersNetworkCheck implements ApplicationRunner {

    private final String databaseHost;
    private final int databasePort;
    private final URI s3Uri;

    OrdersNetworkCheck(
            @Value("${orders.network.database-host}") String databaseHost,
            @Value("${orders.network.database-port}") int databasePort,
            @Value("${orders.network.s3-url}") String s3Url) {
        this.databaseHost = databaseHost;
        this.databasePort = databasePort;
        this.s3Uri = URI.create(s3Url);
    }

    @Override
    public void run(ApplicationArguments arguments)
            throws IOException, InterruptedException {
        checkDatabase();
        checkS3();
    }

    private void checkDatabase() throws IOException {
        InetAddress databaseAddress = InetAddress.getByName(databaseHost);
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress(databaseAddress, databasePort), 3_000);
            System.out.printf("PostgreSQL TCP connected to %s:%d%n",
                    databaseAddress.getHostAddress(), databasePort);
        }
    }

    private void checkS3() throws IOException, InterruptedException {
        HttpRequest request = HttpRequest.newBuilder(s3Uri)
                .method("HEAD", HttpRequest.BodyPublishers.noBody())
                .timeout(Duration.ofSeconds(5))
                .build();

        try (HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(3))
                .followRedirects(HttpClient.Redirect.NEVER)
                .build()) {
            HttpResponse<Void> response =
                    client.send(request, HttpResponse.BodyHandlers.discarding());
            System.out.printf("S3 HTTP status: %d%n", response.statusCode());
        }
    }
}
```

Build with `mvn package` on a machine that can fetch dependencies. Copy the resulting jar to Orders through your existing deployment or management path. The app subnet does not need general internet access just to download Maven dependencies at run time. On Orders, set `ORDERS_DB_HOST` to the PostgreSQL host’s private DNS name and `ORDERS_BUCKET` to the existing bucket name. The commands below assume the lab is in `us-east-1` and no HTTP proxy is configured for the probe.

```bash
export AWS_REGION=us-east-1
export ORDERS_DB_HOST ORDERS_BUCKET
java -jar target/orders-network-check-1.0.0.jar
```

```mermaid
flowchart TD
    RUN["Orders runner"] --> DB["Database TCP check"]
    DB -->|Connected| S3["S3 HTTPS check"]
    DB -->|Error| STOP["Stop with the exception"]
    S3 -->|Response| PRINT["Print HTTP status"]
    S3 -->|Error| STOP
```

1. The **Orders runner** starts the **Database TCP check** first, so its result is independent of any S3 route.
2. If the **Database TCP check** connects, it reports the address and port and moves to the **S3 HTTPS check**.
3. If the **Database TCP check** errors, the runner takes **Stop with the exception**. S3 was not tested.
4. If the **S3 HTTPS check** gets a response, it takes **Print HTTP status**. Even a rejection from S3 demonstrates a working path to the service; it does not grant bucket access.
5. If the **S3 HTTPS check** errors before a response, it takes **Stop with the exception**. The exception helps distinguish name resolution, connection, and TLS failures.

The three-second timeout passed to `Socket.connect` applies to the connection attempt, not to the preceding hostname lookup. The HTTPS client has a connection timeout and a separate request timeout. Neither is a substitute for a deadline on an entire business operation, which might perform several calls and retries.

**Key points**
- Test from the same instance and network path as the application.
- A TCP connection proves transport reachability, not a successful database login.
- An S3 HTTP response proves service reachability, not permission to read or write objects.
- This runner stops at the first failure; an untested dependency has no result.

## Under the Hood

There are two kinds of work here. AWS stores subnet associations, route entries, and security-group rules when you configure the VPC. Java does not build those rules at startup or ask the EC2 API to approve each connection. At run time, the VPC network forwards or drops packets according to the active configuration.

`SpringApplication.run` loads `application.yml`, builds the Spring application context, and creates `OrdersNetworkCheck` with the configured values. Spring Boot then calls `ApplicationRunner.run` on the startup thread. Because this is a non-web application, there is no web listener to start and no incoming request thread involved. The runner makes both checks synchronously.

The first network operation in `checkDatabase` is `InetAddress.getByName`. The Domain Name System, or DNS, maps a name to an address. Java can reuse a cached result; on a lookup that needs DNS, the instance’s normal resolver configuration leads to the VPC Resolver in this lab. Knowing that the database name resolves to `10.42.20.15` tells Java where to send packets. It says nothing about whether any of them will arrive.

```mermaid
sequenceDiagram
    participant J as Java runner
    participant D as VPC Resolver
    participant L as Orders kernel
    participant V as VPC network
    participant P as DB host
    J->>D: Look up database name
    D-->>J: Return private IPv4
    J->>L: Connect to port 5432
    L->>V: Send SYN from port 49160
    V->>P: Deliver SYN to port 5432
    P-->>V: Send SYN ACK to port 49160
    V-->>L: Deliver return packet
    L->>V: Send ACK
    L-->>J: Return from connect
    V->>P: Deliver final ACK
```

1. The **Java runner** looks up the database name. The diagram shows a lookup that reaches the **VPC Resolver**, not a direct DNS connection implemented by the runner.
2. The **VPC Resolver** returns the DB host’s private IPv4 address. Java can now build the destination address for the socket.
3. The **Java runner** calls `Socket.connect`. The **Orders kernel**, the operating system code that manages sockets and packets, starts the TCP connection to `10.42.20.15:5432`.
4. The **Orders kernel** selects a source address and an **ephemeral port**, a temporary client-side port. In this example it sends a `SYN`, the TCP connection request, from `10.42.10.25:49160` through the instance’s network interface.
5. The **VPC network** has a `local` route covering the destination. If the network rules allow the packet, it delivers the `SYN` to the **DB host** on port `5432`.
6. The **DB host** has a process listening on that port, so its kernel sends a `SYN ACK`, acknowledging the request and starting its side of the connection. The destination port on the reply is `49160`, not `5432`.
7. The **VPC network** delivers the return packet to the **Orders kernel**. Security groups are **stateful**: they track allowed connections and permit their response traffic without a separate rule for the reverse direction.
8. The **Orders kernel** sends the final `ACK`, an acknowledgment, to complete its side of the TCP handshake. The **VPC network** forwards it to the **DB host**.
9. The **Orders kernel** can return successfully to the **Java runner** once it sends that acknowledgment. It does not wait for confirmation that the final `ACK` reached the **DB host**, and it has not sent a PostgreSQL login.

The security-group check is not the only filter. A **network access control list**, or network ACL, applies at the subnet boundary. It checks numbered allow and deny rules in order and uses the first match. It is **stateless**: for traffic subject to the ACL, allowing a packet in one direction does not automatically allow its reply. Network ACLs cannot filter traffic to or from the Amazon-provided VPC Resolver. The diagram assumes that the ACLs permit the TCP traffic in both directions.

With restrictive custom ACLs on these two subnets, the initial `SYN` needs app-subnet outbound and database-subnet inbound permission for destination port `5432`. The `SYN ACK` needs database-subnet outbound and app-subnet inbound permission for the client’s ephemeral destination port. Match the client port range used by the systems you run, not just `49160` from the diagram. The default allow rules for the lab let you learn the route and security-group behavior without changing a second set of filters at the same time.

After the database check closes its socket, `HttpClient.send` asks for a different destination: the S3 hostname at TCP port `443`. In this lab, its normal regional hostname can resolve to public S3 addresses. The app subnet still needs a matching route for those addresses. If the connection opens, TLS verifies the server’s identity before the client sends `HEAD`. The request does not become authorized just because TLS and the network worked.

### See It Yourself

On the Orders instance, resolve the database name and watch the handshake. Substitute the address you actually resolved in the packet filter. Leave the capture running in one terminal and run the jar in another.

```bash
getent ahostsv4 "$ORDERS_DB_HOST"
sudo tcpdump -ni any 'host 10.42.20.15 and tcp port 5432'
```

If you see outgoing connection attempts with no reply, you know Orders sent a packet, but not where it was dropped. A missing return rule and a dropped initial packet can look the same from Orders. A TCP reset is different: something actively rejected the connection. Check the listener and host firewall rather than assuming that more retries will help.

From a workstation with AWS CLI access, inspect the VPC’s view. Set `APP_ROUTE_TABLE_ID` and `DB_ROUTE_TABLE_ID` to the two explicitly associated table IDs.

```bash
aws ec2 describe-route-tables \
  --region "$AWS_REGION" \
  --route-table-ids "$APP_ROUTE_TABLE_ID" "$DB_ROUTE_TABLE_ID" \
  --query 'RouteTables[].{Table:RouteTableId,Associations:Associations,Routes:Routes}'
```

Compare the packet’s destination with the routes in the app table, and verify that the table is associated with the actual app subnet. A correct route in an unused table has no effect. A packet capture and a route-table inspection answer different questions; use both before changing rules.

**Key points**
- DNS resolves a name; it does not prove that a connection can be made.
- The guest operating system opens the socket, and the VPC forwards packets according to its configured rules.
- Security groups track allowed connections; network ACLs evaluate each direction separately.
- A timeout does not identify the layer that dropped a packet.

## Keep Egress Intentional

The database uses the VPC’s `local` route. S3 does not. The shortest fix for an S3-only dependency in the same Region is an **S3 gateway endpoint**: a VPC route target that provides access to S3 without going through a public internet gateway or a NAT gateway.

A **prefix list** is a named set of address ranges. When you associate an app route table with an S3 gateway endpoint, AWS adds a route for the Region’s S3 prefix list to that table. The Java application keeps using the same S3 hostname. No public IP needs to be added to Orders, and no security group is attached to the gateway endpoint. The app interface still needs an outbound rule that permits HTTPS to S3.

If Orders must also call an external payment provider, an S3 gateway endpoint cannot carry that traffic. A **public NAT gateway** uses network address translation to let private instances initiate outbound connections to public addresses. In this example, it sits in the optional egress subnet, which has its own default route to the internet gateway. It also has an **Elastic IP address**, a public IPv4 address allocated to the AWS account.

```mermaid
flowchart TD
    APP["App route table"] -->|S3 destination matches| PREFIX["S3 prefix-list route"]
    PREFIX --> EP["S3 gateway endpoint"]
    EP --> S3["Regional S3"]
    APP -->|Other public destination| DEFAULT["Optional default route"]
    DEFAULT --> NAT["Public NAT gateway"]
    NAT --> IGW["Internet gateway"]
    IGW --> PUBLIC["Other public service"]
    APP -->|No matching route| NONE["No path"]
```

1. The **App route table** uses the **S3 prefix-list route** when a destination matches it. That route is more specific than the IPv4 default route.
2. The **S3 prefix-list route** sends packets to the **S3 gateway endpoint**. The endpoint provides a path to **Regional S3**, without passing through the **Public NAT gateway**.
3. For another public destination, the **App route table** can use the **Optional default route** if you configured one. In this design that route targets the **Public NAT gateway**.
4. The **Public NAT gateway** translates the private source address and maintains a mapping for the connection. The **Internet gateway** maps the NAT gateway’s private address to its Elastic IP on the internet-facing path.
5. The **Internet gateway** forwards traffic toward the **Other public service**. Replies follow the reverse path, and the NAT gateway uses its mapping to return them to Orders. The mapping does not let the public service initiate a new connection to Orders.
6. If the **App route table** has no matching route, the result is **No path**. In the S3-only lab, this is the intended result for other public destinations.

A tempting change is to point the app subnet directly at the internet gateway. The following is the wrong fix for a private-only instance. A direct route does not give that interface a public IPv4 mapping.

```bash
# Wrong for this design. Do not run this as part of the lab.
aws ec2 create-route \
  --region "$AWS_REGION" \
  --route-table-id "$APP_ROUTE_TABLE_ID" \
  --destination-cidr-block 0.0.0.0/0 \
  --gateway-id "$IGW_ID" # Orders has no public IPv4 mapping.
```

For the S3-only case, use the endpoint instead. From the workstation, set `VPC_ID` to the Orders VPC and use the app table ID you already inspected. If your VPC already has the intended S3 gateway endpoint, associate the app table with it rather than creating another one.

```bash
aws ec2 create-vpc-endpoint \
  --region "$AWS_REGION" \
  --vpc-id "$VPC_ID" \
  --vpc-endpoint-type Gateway \
  --service-name "com.amazonaws.${AWS_REGION}.s3" \
  --route-table-ids "$APP_ROUTE_TABLE_ID" # Add the S3 route only where needed.
```

A zonal NAT gateway adds cost for time and traffic processed. Sharing one across Zones can also add cross-Zone traffic and make healthy app instances depend on egress in a failed Zone. If you use zonal NAT gateways for a multi-Zone production service, give each app subnet a route to a gateway in its own Zone when egress must survive a Zone failure. An S3 gateway endpoint avoids that NAT path for eligible S3 traffic.

High connection churn can also exhaust NAT source ports for a heavily used destination. The NAT gateway’s `ErrorPortAllocation` metric helps distinguish that condition from an ordinary service timeout. Reuse HTTP connections and bound concurrency rather than respond to every timeout by opening more connections. In particular, do not run the lesson’s one-shot client construction on every production request.

**Key points**
- Use an S3 gateway endpoint for same-Region S3 access from the app route table.
- Use public NAT for private workloads that actually need general outbound IPv4 access.
- A direct internet gateway route cannot supply a missing public IPv4 mapping.
- Account for NAT cost, Zone failure, and connection churn before adding a shared egress path.

## What VPC Networking Is NOT

### A Public IP Address

An address identifies an interface or a mapped public destination. It does not establish reachability by itself. Even if an EC2 instance has a public IPv4 address and an internet gateway path, an inbound request still needs permission from the relevant network rules and a process listening on the destination port.

The inverse is useful: Orders can be reachable by a private client and can call private or supported AWS destinations without a public IPv4 address. Test the database’s private address from Orders. Testing a public address exercises a different path, and adding the routes and rules to make that address reachable could expose the database unnecessarily.

### Database or S3 Authorization

**Authentication** verifies who a caller is. **Authorization** decides what that caller is allowed to do. A security group answers neither question for PostgreSQL. It can allow Orders to open a socket without allowing the database user to log in or run `SELECT` on the orders table.

```mermaid
flowchart TD
    REQ["Database request"] --> TCP["TCP connection opens"]
    TCP -->|No| NET["Inspect network and listener"]
    TCP -->|Yes| LOGIN["TLS identity and login pass"]
    LOGIN -->|No| CERT["Inspect TLS and credentials"]
    LOGIN -->|Yes| AUTH["SQL operation allowed"]
    AUTH -->|No| GRANTS["Inspect database grants"]
    AUTH -->|Yes| SQL["Run the statement"]
```

1. A **Database request** first tests whether the **TCP connection opens**. Without a connection, there is no database session to authenticate.
2. If the **TCP connection opens** check fails, **Inspect network and listener**. Check the destination, routes, filters, and whether PostgreSQL is listening on the private interface.
3. If the **TCP connection opens** check passes, move to **TLS identity and login pass**. A real application should verify the database server’s identity and authenticate with its database credentials.
4. If **TLS identity and login pass** fails, **Inspect TLS and credentials**. A broader subnet route will not fix a certificate or login failure.
5. If **TLS identity and login pass** succeeds, check whether the **SQL operation allowed** decision permits the specific statement.
6. If the **SQL operation allowed** decision is no, **Inspect database grants**. If it is yes, the server can **Run the statement**.

S3 has the same separation. AWS Identity and Access Management, or IAM, and resource policies govern access to the operation and object. A gateway endpoint policy can further limit which requests may use the endpoint; it does not independently grant access to a bucket. Keep the unsigned probe for diagnostics. For a real S3 operation, use an authenticated call through the AWS SDK for Java v2.

### An Allow-All Perimeter

A VPC is not a reason to trust every machine that can route to the database. The following rule admits PostgreSQL traffic from any routable IPv4 source. It does not create a route, but it removes a useful line of defense for every route that exists now or is added later.

```bash
# Wrong. Do not run this as part of the lab.
aws ec2 authorize-security-group-ingress \
  --region "$AWS_REGION" --group-id "$DB_SG_ID" \
  --protocol tcp --port 5432 --cidr 0.0.0.0/0 # Any routable IPv4 source.
```

Instead, set `APP_SG_ID` and `DB_SG_ID` to the groups attached to the lab interfaces. Refer to the app group in the database ingress rule. In this same-VPC path, that permits traffic from the private interfaces associated with the app group. It does not copy the app group’s rules into the database group.

```bash
aws ec2 authorize-security-group-ingress \
  --region "$AWS_REGION" --group-id "$DB_SG_ID" \
  --ip-permissions \
  "IpProtocol=tcp,FromPort=5432,ToPort=5432,UserIdGroupPairs=[{GroupId=${APP_SG_ID}}]" # Allow Orders on 5432.
```

If the broad rule already exists, remove it after verifying the narrower rule against the expected callers. Security-group allows are additive. Adding a precise rule does not cancel a permissive one.

**Key points**
- An address, a network route, and a permission to connect are separate things.
- Network reachability does not prove application access. Test the intended database login and SQL privileges or the intended S3 operation under the application’s identity.
- Scope database ingress to the callers that need it, and remove superseded broad rules.

## Putting It All Together

Start with two EC2 instances that already have an approved management path. The Orders host needs Java 25 and the jar. The database host needs PostgreSQL listening on its private interface on port `5432`. Give neither host a public IPv4 address. Confirm the two explicit route-table associations, apply the narrow database ingress rule, and leave the app table without a default route or S3 endpoint at first.

Run the jar before adding the S3 endpoint. With the lab rules in place, the expected result is that the database TCP check connects and the S3 check cannot reach the service. If the runner fails at PostgreSQL, fix that first: you have not tested S3 yet. Once the database result is understood, add the S3 gateway endpoint to the app table and run the same jar again.

```mermaid
flowchart TD
    APP["Orders on private IPv4"] -->|TCP 5432| LOCAL["VPC local route"]
    LOCAL --> DB["PostgreSQL"]
    APP -->|HTTPS 443 to S3| EP["S3 gateway endpoint"]
    EP --> S3["Regional S3"]
    APP -->|Other public IPv4| NONE["No matching route"]
```

1. **Orders on private IPv4** sends TCP traffic for the database through the **VPC local route**. No public address or egress subnet participates.
2. The **VPC local route** supplies the path to **PostgreSQL**. The database security group permits port `5432` from the app group.
3. **Orders on private IPv4** sends HTTPS traffic for the regional S3 address through the **S3 gateway endpoint**, selected by the S3 route in the app table.
4. The **S3 gateway endpoint** carries the request to **Regional S3**. The service can return an HTTP response without giving the unsigned probe bucket permissions.
5. For **Other public IPv4** destinations, **Orders on private IPv4** has **No matching route** in this lab. Adding S3 access did not add general internet access.

Keep the probe separate from service readiness. If you force every Orders instance to pass both dependency checks at startup, an S3 outage can prevent capacity from starting even when Orders could still handle database-only work. Decide which operations require which dependency, and use these checks to verify the network path from the place those operations actually run.

**Key points**
- Verify the local database path before adding any external path.
- Add the specific S3 route, then rerun the same probe from the same host.
- The final design keeps Orders and PostgreSQL private and leaves unrelated public destinations without a route.
