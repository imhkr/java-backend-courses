# Cloud Concepts, Regions and Availability Zones

The orders API works on your laptop. Then you put it on one rented server near your customers. The first time that server stops responding, customers cannot place orders, even though nothing is wrong with your Java code.

You add a second server. Now you can restart one copy of the application while the other handles requests. But both servers are in the same part of the cloud provider’s infrastructure. When that location has a power or network problem, both copies can become unreachable together.

The next deployment puts the two copies in separate locations within the same geographic area. A load balancer, which accepts requests and forwards them to application instances, sends new requests to the copy that still passes its health checks. Some requests can still fail during the change, but the surviving copy can keep taking orders.

That leaves two decisions you can now make separately: how close the application should be to its customers, and which infrastructure failures it should survive without moving to another geographic area.

**An AWS Region is a geographic area where AWS operates infrastructure, and an Availability Zone is an isolated location within a Region where you can place resources to reduce the chance that one infrastructure failure takes them all offline.**

## The Two Placement Decisions

Cloud computing lets you provision resources such as servers through an API instead of acquiring and installing hardware yourself. A virtual server, for example, is a machine you rent and manage through software. That makes creating two servers easy. It does not make those servers independent. Where you place them determines which failures they can survive together.

Start with the Region. `us-east-1` is an example of a Region identifier, the name you pass to tools and APIs. Choose a Region using the locations of your users and dependent systems, your requirements for where data can reside, and whether the services you need are available there. Measure latency, the time a request takes to complete, from where your customers actually connect. A shorter distance is a useful starting point, not a measurement.

Then choose how to distribute resources across Availability Zones, or AZs, within that Region. An AZ can contain more than one data center, so it is not a building number. The useful distinction is that two different AZs give you separate places to run the application. Choose how many AZs to use based on what must keep working when one is unavailable.

```mermaid
flowchart TD
    U["Orders customers"] --> R["Selected Region"]
    R --> A["Availability Zone A"]
    R --> B["Availability Zone B"]
    A --> J["Orders process A"]
    B --> K["Orders process B"]
```
1. **Orders customers** drive the choice of **Selected Region** because their network paths affect request latency. The arrow represents a placement decision, not a network hop.
2. **Selected Region** contains **Availability Zone A** and **Availability Zone B**. Both locations satisfy the same Region choice.
3. **Availability Zone A** runs **Orders process A**. If that location is disrupted, the process can become unreachable even if the JVM has not crashed.
4. **Availability Zone B** runs **Orders process B**. It can continue serving if it has enough capacity and can still reach the dependencies required to accept an order.

The Region and AZ operate at different scopes. A virtual server runs in one AZ. A service can expose a Regional API while still managing resources that live in individual AZs. So a call to a Regional endpoint, the network address that accepts the API request, does not prove the resource you create can survive an AZ failure. Check the scope of the resource and the design of its dependencies separately.

You will see both **AZ names** and **AZ IDs**. An AZ name such as `us-east-1a` is the label you see in an account. Do not assume that the same name in another account refers to the same physical AZ. An AZ ID such as `use1-az1` identifies the same AZ across accounts. Use names for reading the placement shown in your account and IDs when two teams need to compare physical placement across accounts. The examples are identifiers, not a claim that those two values map to each other in your account.

**Key points**
- Choose a Region for users, data requirements, and service availability.
- Choose AZ placement for the failures the workload must survive.
- Use AZ IDs, not matching name suffixes, to compare physical placement across accounts.

## Ask AWS What Your Account Can See

Suppose the orders team wants to check its placement options before deploying. Amazon EC2, the AWS service that provides virtual servers, exposes an operation named `DescribeAvailabilityZones`. The AWS CLI v2, a command-line tool for AWS APIs, exposes that operation as `aws ec2 describe-availability-zones`. It reports what the requesting account can see in the selected Region; it does not launch a server or guarantee that one can be launched there later.

Keep the check separate from the orders request path. Run it from an operator workstation or a deployment check that already has AWS credentials, meaning the information the CLI uses to authenticate the caller. That identity needs permission for `ec2:DescribeAvailabilityZones`. Both Java examples use the JDK to run the CLI as a separate process. They compile with the JDK alone; to run them, install AWS CLI v2 and make `aws` available on your `PATH`.

```mermaid
flowchart LR
    O["Operator"] --> R["Explicit Region"]
    R --> E["EC2 API"]
    E --> I["Available standard AZs"]
    I --> C["Compare AZ IDs"]
```
1. **Operator** supplies **Explicit Region** so the check inspects the same geographic area the team intends to deploy to.
2. **Explicit Region** directs the AWS CLI to the **EC2 API** for that Region rather than whichever Region happens to be configured on the machine.
3. **EC2 API** returns **Available standard AZs** when the request succeeds and the filters match. Here, available is the reported zone state, not a capacity promise.
4. **Available standard AZs** feed **Compare AZ IDs**. Comparing IDs lets you distinguish physical locations even when account-specific letters differ.

### Wrong: Let the Workstation Choose

The default CLI configuration is useful when the operator deliberately wants the local environment to choose the deployment context. It is a poor fit when the instruction is “check `us-east-1`.” The command below does not express that requirement. If the workstation is configured for a different Region, the call can succeed and print a plausible but irrelevant list. If the CLI cannot resolve a Region, it reports an error instead.

```java
package com.example.placement;

import java.io.IOException;

public final class AmbientRegionCheck {
    public static void main(String[] args) throws IOException, InterruptedException {
        var builder = new ProcessBuilder( // No --region, so CLI configuration chooses.
                "aws", "ec2", "describe-availability-zones",
                "--query", "AvailabilityZones[].ZoneName",
                "--output", "text",
                "--no-cli-pager");

        int status = builder.inheritIO().start().waitFor();
        if (status != 0) {
            System.exit(status);
        }
    }
}
```

### Right: Pass the Region and Inspect the IDs

This command-line check takes exactly one Region argument. It asks for standard AZs, identified by the `availability-zone` type, rather than treating every zone category returned by EC2 as interchangeable. It also filters to the `available` state. It prints names for operators and IDs for comparison. The CLI’s `--query` option sorts the response by ID and selects the two fields to print, so you can compare two runs without relying on the service’s response order.

```java
package com.example.placement;

import java.io.IOException;
import java.util.Objects;

public final class RegionalZoneInventory {
    private final String awsExecutable;

    public RegionalZoneInventory(String awsExecutable) {
        this.awsExecutable = Objects.requireNonNull(awsExecutable);
    }

    public int printAvailableStandardZones(String region)
            throws IOException, InterruptedException {
        var builder = new ProcessBuilder(
                awsExecutable, "ec2", "describe-availability-zones",
                "--region", region, // Target is explicit.
                "--filters",
                "Name=zone-type,Values=availability-zone",
                "Name=state,Values=available",
                "--query", "sort_by(AvailabilityZones, &ZoneId)[].[ZoneName, ZoneId]",
                "--output", "text",
                "--no-cli-pager").inheritIO();

        Process process = builder.start();
        return process.waitFor();
    }

    public static void main(String[] args) throws IOException, InterruptedException {
        if (args.length != 1 || args[0].isBlank()) {
            throw new IllegalArgumentException("Usage: RegionalZoneInventory <aws-region>");
        }

        String region = args[0];
        var inventory = new RegionalZoneInventory("aws");
        System.out.printf("Region: %s%n", region);
        int status = inventory.printAvailableStandardZones(region);
        if (status != 0) {
            System.exit(status);
        }
    }
}
```

The class receives the executable name through its constructor. The entry point waits for the CLI to finish and preserves a nonzero exit status so a deployment check can detect failure. Starting a separate program adds startup work and requires the CLI to be installed wherever the check runs. That is a reasonable trade for a one-off operator command, not something to add to every order request. You can serve an order without asking EC2 which zones exist.

You can also send the inventory request from your terminal without running Java. Run it under the intended identity and keep `--region` in the command. The query below selects the two identity fields and the reported state for inspection.

```bash
aws ec2 describe-availability-zones \
  --region us-east-1 \
  --filters 'Name=zone-type,Values=availability-zone' 'Name=state,Values=available' \
  --query 'AvailabilityZones[].{Name:ZoneName,ID:ZoneId,State:State}' \
  --output table
```

Treat the result as inventory, not an instruction to deploy into whichever two rows sort first. Your deployment still has to select actual locations and verify the resources running in them. A successful command with no matching rows means no zones matched the request in that context. A permissions or connection error means you did not obtain an inventory at all. Do not turn those two outcomes into the same empty list.

**Key points**
- Set the deployment Region explicitly when running a placement check.
- `DescribeAvailabilityZones` reports zone inventory, not spare compute capacity.
- Keep placement discovery out of the orders request path.

## Under the Hood

Two separate paths matter. The **control plane** lets operators inspect and configure cloud resources. The **data plane** handles the workload’s traffic after the resources are configured. `DescribeAvailabilityZones` is a control-plane call. A customer submitting an order to the load balancer is using the data plane. Keeping them separate means a failed inventory call does not have to prevent healthy application instances from serving customers.

### From One Java Line to the EC2 API

Follow `builder.start()` in the inventory class. By this point, Java has assembled a list of command arguments. That list is not an HTTP request. The AWS CLI will turn the Region and filter arguments into an EC2 request after it starts.

```mermaid
sequenceDiagram
    participant M as Main
    participant I as RegionalZoneInventory
    participant B as ProcessBuilder
    participant P as Process
    participant O as Operating system
    participant C as AWS CLI
    participant E as EC2 API
    M->>I: printAvailableStandardZones(region)
    I->>B: start()
    B->>O: Launch with arguments and inherited I/O
    O->>C: Start AWS CLI
    par Java caller
        B-->>I: Return Process handle
        I->>P: waitFor()
    and Child process
        C->>C: Resolve endpoint and credentials, then sign
        C->>E: DescribeAvailabilityZones
        E-->>C: Return matching zones
        C->>C: Sort and print rows
        C->>O: Exit with status
    end
    O-->>P: Make child exit status available
    P-->>I: Return exit status
    I-->>M: Return exit status
```
1. **Main** calls `printAvailableStandardZones(region)`. That method supplies the executable and arguments separately and calls `start()` on **ProcessBuilder**.
2. **ProcessBuilder** asks the operating system to launch **AWS CLI** with those arguments. The command does not go through a shell.
3. **ProcessBuilder** returns a **Process** handle to the inventory method. The handle represents the subprocess, not the result of the AWS request.
4. The inventory method calls `waitFor()` on **Process**. The Java main thread blocks only if the CLI has not exited; the CLI can start or finish before Java reaches this call.
5. **AWS CLI** resolves the endpoint using `--region`, obtains credentials from its configured sources, and signs the request so AWS can authenticate it.
6. **AWS CLI** sends the `DescribeAvailabilityZones` request to the **EC2 API** at the Regional endpoint over HTTPS.
7. **EC2 API** checks the caller’s authorization and, on success, returns the zone records matching the filters.
8. **AWS CLI** applies the query to the returned records and writes the sorted names and IDs to inherited standard output. The records do not pass through the Java heap.
9. **AWS CLI** exits, and the operating system makes its exit status available to Java.
10. `waitFor()` returns that status to the inventory method, which returns it to **Main**. `main()` preserves a nonzero status instead of presenting a failed check as a successful one.

At startup, `RegionalZoneInventory` stores the executable name. `ProcessBuilder` holds the command arguments and, by default, a copy of the Java process’s environment. Calling `inheritIO()` directs the child to use the parent’s standard input, output, and error streams. The CLI can print records and diagnostics directly, so Java does not need to drain output pipes while it waits. Nothing contacts EC2 until the child program runs.

The CLI sends `--filters` to EC2 as part of the request. It applies `--query` locally to the returned records. Explicit Region selection does not select an account; the credentials you run with determine the caller. That is why two operators can run the same Regional command and see different account-specific labels or permissions.

A successful response contains records, not a reserved set of machines. If Java cannot launch `aws`, `start()` throws an `IOException`. If the CLI starts but cannot obtain credentials, reach the endpoint, or get authorization, it can report the problem on standard error and exit with a nonzero status. Preserving the distinction makes a deployment check useful. Catching every failure and printing “no zones available” sends the next engineer looking for an infrastructure outage when the actual problem could be expired credentials.

### From a Customer Request to a Java Process

For HTTP traffic, consider an AWS Application Load Balancer with two registered orders instances, one in each of two enabled AZs. A **target** is a destination registered to receive traffic. A **target group** is the set of destinations associated with a forwarding rule. A **health check** is a periodic request the load balancer sends to determine whether a target should normally receive new requests. In this example, both AZs are enabled on the load balancer, and both destinations are registered in the same target group.

```mermaid
sequenceDiagram
    participant C as Customer
    participant L as Load balancer
    participant A as Orders A
    participant B as Orders B
    par Probe Orders A
        L->>A: Send health check
        alt Unsuccessful response
            A-->>L: HTTP 503
        else No response before timeout
            L->>L: Record probe timeout
        end
        L->>L: Mark A unhealthy once failure threshold is reached
    and Probe Orders B
        L->>B: Send health check
        B-->>L: Return a matching HTTP status
        L->>L: Keep B healthy
    end
    C->>L: Submit order
    L->>B: Forward order
    B-->>L: Return result
    L-->>C: Return result
```
1. **Load balancer** sends the configured health check to **Orders A**.
2. **Load balancer** counts an unsuccessful response or a timeout as a failed check. In this example the configured consecutive-failure threshold is reached, so the load balancer marks **Orders A** unhealthy.
3. **Load balancer** checks **Orders B** independently of **Orders A**.
4. **Orders B** returns a status that matches the configured success codes, so the load balancer keeps it healthy.
5. **Customer** submits an order to **Load balancer**, not to a particular AZ or JVM.
6. **Load balancer** forwards the order to **Orders B** because it is the remaining healthy target in this example.
7. **Orders B** handles the request on its application server and returns the result to **Load balancer**.
8. **Load balancer** sends the result back to **Customer**. Neither the customer request nor the Java handler needs to call the EC2 inventory API.

Deployment establishes the listener, the component configured to accept traffic on a protocol and port, and the forwarding rule, target registrations, and health check configuration. At run time, load balancer nodes accept connections, apply the rule, and use target health to select where to send requests. Each Java process has its own HTTP server and execution resources. The load balancer forwards an HTTP request; it does not move a Java thread from one JVM to another.

There is no instant handoff when an AZ fails. A previously healthy target is marked unhealthy after the configured number of consecutive failed checks. A newly registered target needs only one successful check to become healthy. During that interval, requests sent toward the failing target can time out or fail. An in-flight request cannot resume on the second JVM just because the second JVM is healthy. Also, the behavior in the diagram assumes at least one healthy target. An Application Load Balancer can send traffic to unhealthy targets when all registered targets in the enabled AZs are unhealthy. A health check is not a guarantee that traffic stops if the entire application is broken.

### See It Yourself

Run the zone inventory command and compare its names and IDs with the placement displayed for your instances in the AWS console. If a second account is part of the design, compare its results by ID. In the Java program, put a breakpoint on `builder.start()` and inspect `builder.command()` to see the arguments that will reach the CLI. Let `process.waitFor()` return and inspect the exit status. The zone records appear on the console; the Java program receives the status, not a list of records.

In a non-production deployment, continuously send a test request through the load balancer while stopping one orders process. Watch the target group’s health view and your client’s response codes and timeouts. Record when the process stops, when the target becomes unhealthy, and whether the survivor handles the offered traffic. This exercises removal of an unhealthy target. It is not a full AZ outage simulation.

**Key points**
- Java starts the AWS CLI; the CLI makes the EC2 network call.
- Inventory is control-plane work; forwarding an order is data-plane work.
- Health checks take time, and routing to a survivor does not recover an in-flight request.

## Design for the Zone You Lose

A deployment can have one instance in each of two AZs and still fail under load. If the two instances normally split requests, size the survivor to handle the full incoming workload once routing converges, plus any retries from customers and upstream services. The surviving process can run out of request threads or downstream connections. You have removed a placement problem and exposed a capacity problem.

Size for the workload you need to sustain after the loss, not just for the steady state with every instance running. Test the surviving side with realistic request mixes and observe request latency, connection use, and failures. For example, an instance can answer a short health check promptly while order submissions queue behind slow database calls. Target health and successful order throughput measure different things.

```mermaid
flowchart TD
    F["One AZ becomes unreachable"] -->|Routing converges on a reachable, healthy target| S["Surviving orders instance"]
    S --> Q{"Capacity and dependencies ready?"}
    Q -->|Yes| C["Orders continue"]
    Q -->|No| D["Orders slow or fail"]
```
1. **One AZ becomes unreachable**. If the load balancer remains reachable and can route to the healthy **Surviving orders instance**, new requests can reach it as routing converges. Some requests may fail before that happens.
2. The **Surviving orders instance** is only useful if the answer to **Capacity and dependencies ready?** is yes. Check both the load it can handle and the systems it needs to complete an order.
3. On **Yes**, **Orders continue** because the surviving path has enough capacity and can reach the required state.
4. On **No**, **Orders slow or fail** because the surviving target queues requests, times out, or cannot complete the required work. A second process does not fix any of those by itself.

### Wrong: Keep the Order on the Instance

Suppose the API acknowledges an order as soon as it adds it to a map. That map lives in the memory of one JVM. Another JVM has a different map. A restart clears the original, and a retry on a different target can be accepted as a new order. `ConcurrentHashMap` allows safe concurrent access within one process; it does not share data across instances.

```java
package com.example.placement;

import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

public final class LocalOrderReceiver {
    private final ConcurrentMap<UUID, String> orders = new ConcurrentHashMap<>();

    public boolean accept(UUID orderId, String payload) {
        return orders.putIfAbsent(orderId, payload) == null; // Only this JVM sees the order.
    }
}
```

### Right: Make Both Instances Use the Same Order Store

Use a database both targets can reach and whose deployment meets your failure requirements. The primary key below enforces uniqueness for an order ID in that database. Apply the schema before starting either instance. Giving an order a stable identifier means the caller can retry the same operation using the same ID rather than creating another one after a timeout.

```sql
CREATE TABLE accepted_orders (
    order_id uuid PRIMARY KEY,
    payload text NOT NULL
);
```

This example uses JDBC, Java’s database access API, with the PostgreSQL JDBC driver. Both processes receive a `DataSource`, which supplies database connections. The `accept` method owns the transaction and reports success only after `commit()` returns. A first insert returns `true`; a repeat with the same ID leaves the earlier record in place and returns `false`.

```java
package com.example.placement;

import java.sql.SQLException;
import java.util.Objects;
import java.util.UUID;

import javax.sql.DataSource;

public final class SharedOrderReceiver {
    private final DataSource dataSource;

    public SharedOrderReceiver(DataSource dataSource) {
        this.dataSource = Objects.requireNonNull(dataSource);
    }

    public boolean accept(UUID orderId, String payload) throws SQLException {
        String sql = """
                INSERT INTO accepted_orders (order_id, payload)
                VALUES (?, ?)
                ON CONFLICT (order_id) DO NOTHING
                """;

        try (var connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try (var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, orderId);
                statement.setString(2, payload);
                boolean inserted = statement.executeUpdate() == 1;
                connection.commit(); // Commit the shared record before reporting success.
                return inserted;
            } catch (SQLException failure) {
                try {
                    connection.rollback();
                } catch (SQLException rollbackFailure) {
                    failure.addSuppressed(rollbackFailure);
                }
                throw failure;
            }
        }
    }
}
```

`javax.sql.DataSource` is part of Java SE, not the old Java EE namespace. The code uses PostgreSQL’s `ON CONFLICT` handling so deduplication happens where both instances can see it. In a real API, validate that a repeated ID carries the same order rather than treating a different payload as a successful retry. A connection error at commit can leave the application unsure whether the database committed; the stable ID lets a later request check or repeat the write without inserting a second row. It does not make a separate payment or notification happen exactly once.

This code fixes the process-local state problem. It cannot make a single-AZ database survive a zone loss. If the database becomes unreachable when Orders A disappears, Orders B has nowhere to persist an order. If the database deployment can switch to a surviving copy, that switch can still interrupt connections and writes. Test the whole order path, including reconnecting to the database, not just whether the load balancer forwards to Orders B.

There is a cost to keeping service capacity in more than one zone. You run extra resources, reserve headroom on the surviving path, and may add network hops between application and data. Some cross-AZ traffic can also incur transfer charges, depending on the services and path. A short-lived development environment that can be rebuilt may reasonably use one zone. For an orders system with a requirement to keep accepting writes during a zone disruption, paying for a surviving path is part of meeting that requirement.

**Key points**
- Size the surviving path for the traffic it must carry after a failure.
- Keep accepted orders in shared durable storage, not JVM memory.
- Verify the database and other required dependencies can survive the same failure.

## What Multi-AZ Placement Is NOT

```mermaid
flowchart LR
    M["Multi-AZ placement"] --> R["Not a second Region"]
    M --> B["Not a backup"]
    M --> C["Not automatic scaling"]
```
1. **Multi-AZ placement** spreads resources across AZs within one Region.
2. **Not a second Region** means both locations still depend on the selected Region.
3. **Not a backup** means redundant application instances do not create a recoverable copy of deleted or corrupted data.
4. **Not automatic scaling** means placing a target in another AZ does not add capacity when traffic rises or a target fails.

### Not a Second Region

Two AZs in one Region do not meet a requirement to keep serving after that entire Region becomes unreachable. For that requirement, you need another Region and a plan for how requests move there and what data it can serve. That plan has its own latency, cost, operating, and data consistency consequences. Start by stating the failure you have to survive. Do not take on a second Region just because it sounds like the next step after adding an AZ.

### Not a Backup

A backup is a recoverable copy of data. Two application instances writing to the same database both see the effects of an accidental deletion. Even when the database has a replica, meaning another copy that follows changes, the deletion may propagate to the replica. Decide separately how far back you must be able to recover and how long restoring that data may take. Test that you can restore a copy and that it contains the orders you expect.

### Not Automatic Scaling

Automatic scaling changes capacity according to a policy. AZ placement changes where capacity runs. Even if you configure scaling separately, extra instances need time to start and pass health checks. If the orders API must withstand the first minutes of a disruption, verify that capacity already running outside the failed AZ can carry the required traffic. Do not count instances that have yet to start.

**Key points**
- A second AZ and a second Region address different failures.
- Redundant serving capacity does not replace a tested data restore.
- A scaling policy does not replace immediately available capacity.

## Putting It All Together

Write an outcome before you draw the deployment: “If one AZ becomes unreachable, the orders API must keep accepting new orders through the same endpoint once unhealthy targets are removed.” Add explicit limits for the interruption and the traffic the survivor must carry. The requirement makes decisions about placement, state, and testing easier to review.

For this application, choose one Region near the customers that meets data and service requirements. Run the Regional inventory check under the deployment identity, then confirm the running resources actually land in two distinct AZ IDs. Put one orders instance in each. Register both with the load balancer, and have both use an order store designed to remain usable when either application AZ is lost.

```mermaid
flowchart TD
    R["Choose one Region"] --> Z["Select two distinct AZ IDs"]
    Z --> P["Deploy two orders targets and verify placement"]
    P --> D["Connect to shared order store"]
    D --> T["Test each target loss under load"]
    T --> A["Exercise loss of each AZ across the order path"]
    A --> V{"Full order path meets AZ-loss requirement?"}
    V -->|Yes| S["Keep and monitor design"]
    V -->|No| F["Fix failure and repeat"]
    F --> T
```
1. **Choose one Region** based on user latency, data requirements, and the services the application needs.
2. **Select two distinct AZ IDs** so the intended locations are genuinely different and can be compared across accounts.
3. **Deploy two orders targets and verify placement** by checking the actual AZ IDs of the running resources.
4. **Connect to shared order store** so either target can record an order and detect a retry with the same ID.
5. **Test each target loss under load** to observe health checks, routing, and the surviving process.
6. **Exercise loss of each AZ across the order path**, including the target and required network and database dependencies affected by losing that AZ.
7. Ask **Full order path meets AZ-loss requirement?** using durable writes through the same customer endpoint, interruption time, latency, and errors.
8. On **Yes**, **Keep and monitor design**. On **No**, **Fix failure and repeat** the relevant exercises before signing off.

In a first exercise, take Orders A out of service under test load. Repeat with Orders B out of service. The two outcomes can differ if the targets have different access to dependencies or if they do not have equal capacity. Then test dependency loss separately. The target-loss test proves you can route around one unavailable process; a zone-resilience claim needs evidence that the remaining network paths, state, and capacity are also usable.

That is the change from the first deployment: instead of counting servers, you can name what still works when a location stops answering. Region selection puts the application in the right geographic area. AZ placement gives you another place to run it. The surviving request path is what keeps the orders API available.

**Key points**
- Start with a measurable requirement for what must keep working.
- Verify actual AZ placement and exercise the full request path under load.
- Count successful orders on the survivor, not just healthy targets.
