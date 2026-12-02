# EC2 and Auto Scaling

On Monday, your Java quote API runs on one Amazon Elastic Compute Cloud (EC2) instance, a virtual machine rented from AWS. The service answers `GET /quotes/SKU-42` all morning. At noon, a promotion sends enough traffic to fill its request threads. Clients start timing out even though the machine is still running.

You launch a second machine and copy the application over. That helps until the next release: one machine runs the new build, the other still runs the old one, and nobody wants to terminate either until they know how to rebuild it.

The next deployment starts with a tested machine image: a reusable disk image containing Linux, Java 25, and the application. Both machines launch from that image. An Application Load Balancer (ALB), an AWS service that distributes HTTP requests, checks whether each copy can accept traffic before normally routing to it.

Now you ask AWS to maintain two machines rather than asking someone to keep two particular machines alive. You also give AWS a demand signal and permission to add up to two more. A failed machine becomes something to replace, not something the next shift must repair by hand.

**EC2 Auto Scaling is an AWS service that maintains a configurable number of EC2 instances from a shared launch specification, replacing unhealthy instances and adjusting capacity when a scaling policy calls for it.**

## Replace Machines, Not Data

An Auto Scaling group (ASG) is the set of instances managed together. Its *desired capacity* is the amount of capacity it tries to maintain. This lab measures it in instances; a group with instance weights can measure it in capacity units. Its *minimum* and *maximum* bound what a scaling policy can request. For the quote API, start with a minimum of two, a desired capacity of two, and a maximum of four. If one instance dies while the desired capacity is two, the group launches a replacement without needing a traffic increase.

A *launch template* is the group's versioned recipe for new machines. It specifies the machine image, the instance type, and the network rules to attach. An *instance type* determines the machine's compute and memory resources. An Amazon Machine Image (AMI) is the launchable image registered with EC2. Pin the group to a numbered template version so replacements use the specified AMI. Changing the pinned version does not update instances that are already running.

Place the group across two Availability Zones, separate locations in the same AWS Region. Each instance launches into a *subnet*, a range of network addresses in one zone. The group tries to balance capacity across its configured zones. Two zones reduce exposure to a single-zone failure, but the instance left serving traffic must still have enough capacity to carry the load while you recover.

A *target group* is the ALB's list of application backends and the settings used to check them. The ASG registers instances with the target group. The ALB sends requests to eligible targets. That division matters: the group decides which machines should exist, and the load balancer decides which can serve a request.

```mermaid
flowchart LR
    C["Client"] --> B["Internal ALB"]
    B --> A["Quote API in Zone A"]
    B --> D["Quote API in Zone B"]
    G["Auto Scaling group"] --> A
    G --> D
```

1. The **Client** connects to the **Internal ALB** rather than remembering an instance address.
2. The **Internal ALB** can forward to **Quote API in Zone A** or **Quote API in Zone B** when those targets pass their health checks.
3. The **Auto Scaling group** launches and replaces the machines that run **Quote API in Zone A** and **Quote API in Zone B**. Those arrows represent capacity management, not HTTP traffic.

This works because the sample API is stateless: any copy can answer a request without reading anything left on the machine by a previous request. A cart held in a Java map or a receipt written to a local file would break that assumption. A replacement gets a new disk from the image, not the departing instance's runtime data.

**Key points**
- Desired capacity is a count to maintain, not a list of machines to preserve.
- The ASG manages instances; the ALB routes requests.
- Use separate zones for failure isolation and keep durable application state off replaceable machines.

## Make Each Launch Repeatable

### Build the Java application

The example has one business endpoint and one *readiness probe*, an HTTP endpoint that reports whether the application can accept traffic. Put both on port `8080`. If the probe runs on a separate management port, it can succeed while the port that handles customer traffic is broken.

Use Maven 3.9 or later with Java 25. This `pom.xml` builds an executable JAR. Spring Boot Actuator supplies the operational health endpoint, and Spring MVC handles the quote request.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>quote-api</artifactId>
    <version>1.0.0</version>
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
            <artifactId>spring-boot-starter-actuator</artifactId>
        </dependency>
    </dependencies>
    <build>
        <finalName>quote-api</finalName>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Put `QuoteApplication.java` and `QuoteController.java` in `src/main/java/com/example/quotes/`. The controller returns a fixed training price. Its `X-Release` header identifies the build, so you can see a rollout without changing the price clients receive.

```java
package com.example.quotes;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class QuoteApplication {
    public static void main(String[] args) {
        SpringApplication.run(QuoteApplication.class, args);
    }
}
```

```java
package com.example.quotes;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class QuoteController {
    private final String release;

    public QuoteController(@Value("${quotes.release}") String release) {
        this.release = release;
    }

    @GetMapping(value = "/quotes/SKU-42", produces = MediaType.TEXT_PLAIN_VALUE)
    public ResponseEntity<String> quote() {
        return ResponseEntity.ok()
                .header("X-Release", release)
                .body("SKU-42: 1299 cents\n");
    }
}
```

In `src/main/resources/application.yml`, enable the probes explicitly because the service runs on EC2, not in Kubernetes. *Graceful shutdown* gives requests in progress time to finish when the process is stopped normally.

```yaml
server:
  port: 8080
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
management:
  endpoints:
    web:
      exposure:
        include: health
  endpoint:
    health:
      probes:
        enabled: true # Expose readiness on an EC2 host.
quotes:
  release: v1
```

### Bake and launch the image

Build with `mvn package`. Use a disposable, EBS-backed x86-64 Linux EC2 instance as the builder, with Java 25 at `/usr/bin/java` and `systemd`, the Linux service manager. Copy `target/quote-api.jar` and the following `quote-api.service` file to the builder using your approved access path. Baking means putting the application into the image before launch rather than downloading or building it every time a replacement starts.

```ini
[Unit]
Description=Quote API

[Service]
User=quoteapp
Group=quoteapp
ExecStart=/usr/bin/java -jar /opt/quote-api/quote-api.jar
Restart=on-failure
RestartSec=3s
TimeoutStopSec=40s

[Install]
WantedBy=multi-user.target
```

On a fresh builder, install the files and verify readiness locally. `enable` makes the service start on future boots; `--now` starts it on this one.

```bash
sudo useradd --system --user-group --no-create-home quoteapp
sudo install -D -m 0644 quote-api.jar /opt/quote-api/quote-api.jar
sudo install -m 0644 quote-api.service /etc/systemd/system/quote-api.service
sudo systemctl daemon-reload
sudo systemctl enable --now quote-api
curl --fail --show-error --retry 30 --retry-connrefused \
  --retry-delay 1 --max-time 5 http://localhost:8080/actuator/health/readiness
```

Run the remaining AWS commands from an authenticated AWS CLI v2 shell in the same Region. Set `BUILDER_ID` to the disposable builder's instance ID. By default, `create-image` can reboot the source to capture its disks consistently, so do not run it against a serving instance. Keep credentials, build caches, and other builder-only material out of the image. The quote API needs no AWS credentials.

```bash
AMI_ID=$(aws ec2 create-image \
  --instance-id "$BUILDER_ID" --name quote-api-v1 \
  --query ImageId --output text)
aws ec2 wait image-available --image-ids "$AMI_ID"
```

```mermaid
flowchart LR
    J["Quote API JAR"] --> I["Baked AMI"]
    I --> T["Launch template version 1"]
    T --> R["Quote API replicas"]
```

1. The **Quote API JAR** is installed in the **Baked AMI** alongside Java 25 and the enabled `systemd` unit.
2. The **Baked AMI** is referenced by ID in **Launch template version 1** so launches use a specific image.
3. The ASG uses **Launch template version 1** to start **Quote API replicas**. Each replica runs its own Java process without waiting for a build server.

### Wire up traffic and capacity

For this private lab, use an existing virtual private cloud (VPC), an isolated AWS network. Set `VPC_ID`, `SUBNET_A`, and `SUBNET_B` to that VPC and two private subnets in different zones with room for the ALB and instances. Use two *security groups*, sets of network traffic rules. Set `ALB_SG` to one that permits port `80` from your lab clients and permits outbound connections to the application on `8080`. Set `APP_SG` to one that permits inbound `8080` from `ALB_SG`, not from the client network. Run HTTP tests from inside the VPC or a connected network. The lab uses private HTTP; choose transport encryption for real customer traffic.

Create the ALB, its target group, and its *listener*, the port and protocol on which it accepts connections. The listener forwards to the target group. Configure the target group to require HTTP `200` from the readiness path and to allow up to 30 seconds for traffic already in flight when a target is removed.

```bash
ALB_ARN=$(aws elbv2 create-load-balancer \
  --name quote-api-alb --type application --scheme internal \
  --subnets "$SUBNET_A" "$SUBNET_B" --security-groups "$ALB_SG" \
  --query 'LoadBalancers[0].LoadBalancerArn' --output text)

TG_ARN=$(aws elbv2 create-target-group \
  --name quote-api-tg --vpc-id "$VPC_ID" --target-type instance \
  --protocol HTTP --port 8080 \
  --health-check-path /actuator/health/readiness --matcher HttpCode=200 \
  --health-check-interval-seconds 15 --health-check-timeout-seconds 5 \
  --healthy-threshold-count 2 --unhealthy-threshold-count 2 \
  --query 'TargetGroups[0].TargetGroupArn' --output text)

aws elbv2 wait load-balancer-available --load-balancer-arns "$ALB_ARN"
aws elbv2 create-listener --load-balancer-arn "$ALB_ARN" \
  --protocol HTTP --port 80 \
  --default-actions "Type=forward,TargetGroupArn=$TG_ARN"

aws elbv2 modify-target-group-attributes --target-group-arn "$TG_ARN" \
  --attributes Key=deregistration_delay.timeout_seconds,Value=30
```

An *ARN*, or Amazon Resource Name, identifies an AWS resource. Pass the target group's ARN to the ASG so registration follows membership automatically. Use an x86-64 instance type available in both lab zones; the example uses `m7i.large`. The launch template below requires tokens when calling the instance metadata service, the local endpoint that provides instance information.

```bash
aws ec2 create-launch-template --launch-template-name quote-api-lt \
  --launch-template-data "{
    \"ImageId\":\"$AMI_ID\",
    \"InstanceType\":\"m7i.large\",
    \"SecurityGroupIds\":[\"$APP_SG\"],
    \"MetadataOptions\":{\"HttpTokens\":\"required\"}
  }"

aws autoscaling create-auto-scaling-group \
  --auto-scaling-group-name quote-api-asg \
  --launch-template 'LaunchTemplateName=quote-api-lt,Version=1' \
  --vpc-zone-identifier "$SUBNET_A,$SUBNET_B" \
  --target-group-arns "$TG_ARN" \
  --min-size 2 --desired-capacity 2 --max-size 4 \
  --health-check-type ELB --health-check-grace-period 120 \
  --default-instance-warmup 120
```

**Key points**
- Bake the tested JAR and enabled service into the AMI; keep secrets out of it.
- Probe readiness on the port that serves application requests.
- Pin the ASG to a numbered launch template and let it register targets.

## Under the Hood

The `create-auto-scaling-group` command writes configuration to the AWS *control plane*, the APIs and services that manage resources. It does not start a local process that keeps two servers alive. Once the call finishes, AWS continues the work. The *data plane*, which carries application traffic, is separate: an HTTP request does not go through the Auto Scaling API.

The following sequence shows one of the two initial launches and one successful request. Instance boot and target registration are separate tracks; registration does not wait for Spring Boot to report readiness.

```mermaid
sequenceDiagram
    participant Ops as Operator
    participant Group as ASG
    participant VM as EC2
    participant Targets as ELB control plane
    participant Bal as ALB
    participant App as Quote API
    Ops->>Group: Create group at desired two
    Group->>VM: Launch from template version 1
    par Instance boot and application startup
        VM->>App: systemd starts Java
    and Target registration and initial health checks
        Group->>Targets: Register instance in target group (port 8080)
        loop Initial probes until the target is healthy
            Bal->>App: Attempt HTTP readiness probe on port 8080
            opt Probe reaches Actuator
                App-->>Bal: Return 503 before readiness or 200 when ready
            end
        end
    end
    Ops->>Bal: GET /quotes/SKU-42
    Bal->>App: Forward request
    App-->>Bal: Return quote response
    Bal-->>Ops: Return quote response
```

1. **Operator** creates the **ASG** with a desired capacity of two. The group has a desired count and a membership list; neither is a count of ready Java processes.
2. The **ASG** requests a launch from **EC2** using launch template version 1 and a configured subnet. EC2 prepares the instance's network interface and a root disk from the image's snapshot. The new instance boots its own Linux kernel.
3. On the boot track, Linux on **EC2** starts `systemd`, which invokes `/usr/bin/java -jar …` for the **Quote API**. The JVM loads the application, and Spring builds the application context, the registry of application objects. Boot creates embedded Tomcat during context refresh. `WebServerStartStopLifecycle` starts it listening later in that refresh, after singleton beans such as `QuoteController` have been built.
4. On the registration track, the **ASG** registers the instance with the **ALB** target group as part of bringing the instance into service. The target record is identified by instance ID and port. For an instance target, the ALB connects to the instance's primary private IP address. Registration says *where* to connect, not whether the connection will work.
5. The **ALB** probes **Quote API** over HTTP. Early probes can fail to connect. Once Tomcat is listening, the readiness endpoint can still return `503` if Spring Boot has not finished startup work, such as invoking its startup runners. The interval and thresholds determine how quickly the ALB detects a change; they are not a deadline for the Java process to start.
6. **Quote API** returns `200` when it is ready. Actuator derives the probe result from Boot's `ApplicationAvailability` state, which changes to `ACCEPTING_TRAFFIC` after startup completes. The **ALB** uses the health-check result to make a registered target eligible for normal routing. An initially registered target needs one successful check to become healthy; recovery from `unhealthy` uses the configured healthy threshold.
7. **Operator** sends `GET /quotes/SKU-42` to the **ALB** listener using the load balancer's DNS name. The operator does not need to know which instances exist.
8. The **ALB** selects an eligible target and forwards the request to **Quote API** on port `8080`. In this setup, a Tomcat worker thread handles the request. Spring MVC's `DispatcherServlet` dispatches it to the controller method selected by the request path and HTTP method.
9. **Quote API** writes the response body and `X-Release` header on the backend connection to the **ALB**. The controller does not query the ASG, and adding a replica creates another JVM rather than more worker threads inside this one.
10. The **ALB** returns the response to **Operator** over the client connection. A later request can go to another target, which is why the endpoint must not require memory from a previous request.

Three statuses matter during an incident. EC2 can show a machine as `running` while Linux is still starting services. The ASG can show it as `InService` while its target is not yet healthy. The target group tracks states such as `initial`, `healthy`, `unhealthy`, and `draining` independently. These states answer different questions: is the EC2 instance running, what stage of the ASG lifecycle is it in, and what is its status as a load balancer target? Target health affects normal routing but does not rule out fail-open routing.

The 120-second *health-check grace period* starts when the instance enters `InService`. It gives the application time to start before the group acts on failed health checks; it does not make the ALB send traffic sooner or protect an instance that has already stopped running. *Instance warmup* is a separate scaling and rollout setting. It gives new capacity time to settle before the group makes certain further decisions, including policy-driven scale-in during scale-out warmup. In this lab both settings are `120` seconds for convenience; tune them from observed startup and traffic behavior, not from each other.

### See It Yourself

Run these commands repeatedly while the ASG launches a machine. Match the instance IDs between the first two results, then look at scaling activity for launch failures and their causes. On the instance itself, `sudo journalctl -fu quote-api` shows when Java actually started. Together these views distinguish an EC2 placement problem, a connection problem, and an application boot failure.

```bash
aws autoscaling describe-auto-scaling-groups \
  --auto-scaling-group-names quote-api-asg \
  --query 'AutoScalingGroups[0].{Desired:DesiredCapacity,Instances:Instances[].{Id:InstanceId,Life:LifecycleState,Health:HealthStatus}}'

aws elbv2 describe-target-health --target-group-arn "$TG_ARN" \
  --query 'TargetHealthDescriptions[].{Id:Target.Id,Port:Target.Port,State:TargetHealth.State,Reason:TargetHealth.Reason}'

aws autoscaling describe-scaling-activities \
  --auto-scaling-group-name quote-api-asg --max-items 5
```

**Key points**
- A successful create call records intent; it does not prove the API is serving.
- Instance lifecycle, application readiness, and ALB target health are distinct.
- Debug from the scaling activity to the target health reason to the Java service log.

## Scale on Demand, Then Check the Bottleneck

Without a scaling policy, the group replaces failed machines but does not add capacity because traffic grew. *Target tracking* is a scaling policy that adjusts desired capacity to keep a measured value near a target. For a service whose requests cost roughly the same to handle, start by measuring requests per healthy target. A service mostly waiting on network calls can exhaust its request threads while CPU usage remains low, so tracking CPU alone may miss the bottleneck.

```mermaid
flowchart LR
    R["Requests"] --> M["Requests per target"]
    M --> P["Target tracking policy"]
    P --> D["Desired capacity: 2 to 4"]
    D --> A["Registered targets"]
    A -->|"Pass health checks"| H["Healthy targets"]
    H -->|"Denominator when any are healthy"| M
    A -->|"Denominator when none are healthy"| M
```

1. **Requests** contribute to **Requests per target** as the load balancer sends them to the target group.
2. **Requests per target** is the signal used by the **Target tracking policy**.
3. The **Target tracking policy** can raise or lower **Desired capacity: 2 to 4**. The bounds still apply if the signal remains above or below the target.
4. **Desired capacity: 2 to 4** drives launches or removals, changing the set of **Registered targets**. A new target does not count toward **Healthy targets** until it passes the health checks.
5. The metric divides the request count by the number of **Healthy targets** when any are healthy, or by the number of **Registered targets** when none are healthy but targets are registered. The policy can react to subsequent measurements, but not in time to save requests that already timed out.

Use the predefined `ALBRequestCountPerTarget` metric. CloudWatch, the AWS metrics service, provides the observations used by the policy. For this metric, `600` means 600 requests per target per minute, or about 10 per second if arrivals are evenly spaced. It is an illustrative target, not a benchmark. The *resource label* identifies the ALB and target group using the resource portions of their ARNs.

```bash
cat > request-scaling.json <<EOF
{
  "TargetValue": 600.0,
  "PredefinedMetricSpecification": {
    "PredefinedMetricType": "ALBRequestCountPerTarget",
    "ResourceLabel": "${ALB_ARN#*:loadbalancer/}/${TG_ARN##*:}"
  }
}
EOF

aws autoscaling put-scaling-policy \
  --auto-scaling-group-name quote-api-asg \
  --policy-name quote-per-target \
  --policy-type TargetTrackingScaling \
  --target-tracking-configuration file://request-scaling.json
```

At 2,400 requests per minute with two healthy targets, the simple average is 1,200 per target. Four healthy targets would bring it to 600 at the same demand. That is planning arithmetic, not a promise about the size or timing of a scaling action. The policy needs measurements, EC2 needs to place and boot machines, and the ALB needs to check them. A short burst can be over before a new target serves its first request.

Pick the production target by load-testing one representative instance. Find where latency and errors start rising, then set the target below that point so existing machines have room during a scale-out. Check tail latency, for example the 95th percentile, the time within which 95% of requests finish. Test with a zone's worth of capacity unavailable, too. The average at steady load can look fine while the surviving instances time out during a failure.

An ASG can make a shared bottleneck worse. If a future version uses a database connection pool of 20 connections per JVM, two instances could open 40 connections, four could open 80, and a rollout might briefly add more. If the database is already saturated, more callers can increase queueing rather than throughput. Set per-instance limits against the total downstream budget, including replacement headroom, before raising the group's maximum.

### Replace the failure you actually detect

A running machine is not proof of a healthy service. The wrong setting below still allows the ALB to stop normal routing to a broken target, but the ASG will not replace it *on the basis of the ALB check*. The right setting adds load balancer health to the ASG's EC2 health checks. The lab is already configured this way; the first command is for comparison only.

```bash
# Wrong for this service: a dead Java process can leave EC2 healthy.
aws autoscaling update-auto-scaling-group \
  --auto-scaling-group-name quote-api-asg --health-check-type EC2

# Right: an ALB-reported unhealthy target can trigger replacement.
aws autoscaling update-auto-scaling-group \
  --auto-scaling-group-name quote-api-asg \
  --health-check-type ELB --health-check-grace-period 120
```

Make readiness checks cheap and specific to the instance. If every copy marks itself unready whenever a shared database has a brief outage, replacing those copies will not repair the database. If every registered target is unhealthy across the enabled zones, the ALB can *fail open*, meaning it can route to unhealthy targets. Readiness is a routing signal, not a guarantee that callers cannot reach a failing application.

On a planned removal, *deregistration* takes a target out of normal routing, and *draining* gives in-flight requests a chance to finish before termination. The ALB's 30-second deregistration delay and Boot's graceful shutdown setting govern different stages. Set them with the application's request deadlines in mind, and verify both in a rollout. Neither setting saves a request interrupted by a machine crash.

**Key points**
- Match the scaling metric to the bottleneck and leave headroom for launch time.
- Budget downstream connections and work across the whole fleet, including replacements.
- Enable ALB health checks for replacement when machine health alone cannot detect the failure.
- Treat draining as protection for planned removals, not crashes.

## What EC2 Auto Scaling Is NOT

```mermaid
flowchart LR
    G["Group adds an instance"] --> J["Another JVM of the same size"]
    G --> S["A fresh local disk"]
    G --> W["A target that must become ready"]
```

1. **Group adds an instance** creates **Another JVM of the same size** when the launch template is unchanged. The existing JVMs do not gain memory.
2. **Group adds an instance** creates **A fresh local disk** from the AMI. It does not copy sessions or writes from a serving machine.
3. **Group adds an instance** creates **A target that must become ready**. A higher desired count alone does not mean more requests can be served now.

### A bigger JVM

Adding copies is *horizontal scaling*. Increasing resources per copy is *vertical scaling*. If a single request needs more memory than any current JVM can supply, adding a fifth identical JVM does not make the request fit. Fix excessive allocation, bound the work, or test a larger instance type. A larger type belongs in a new launch template version and must be rolled out; editing the recipe does not resize a running machine.

### A state replication system

The AMI copies what was installed when it was created, not changes that happen after launch. Routing repeat clients to the same target can hide this distinction during normal operation, but it cannot recover a session when that target dies. If any request can be routed to any copy, persistent records need a shared durable home and application code must handle retries without duplicating important effects.

### An instant capacity guarantee

The group can ask for a machine and still wait or fail to get one. A subnet can run out of addresses, an account can hit a compute quota, or a zone can run short of the requested instance type. Even a successful launch still needs JVM startup and health checks. For a known event with a fixed start time, raise capacity and verify healthy targets before clients arrive rather than relying on reactive scaling to catch up.

**Key points**
- More instances increase aggregate capacity, not per-request memory.
- An AMI reproduces a build, not a serving instance's state.
- Plan spare healthy capacity for demand that can arrive faster than a launch.

## Putting It All Together

Deploy `v2` by changing `quotes.release` in `application.yml`, rebuilding, and baking a new AMI using the same builder procedure. Set `AMI_V2` to its ID after it becomes available. An *instance refresh* is an ASG operation that replaces instances in batches. Use it to roll out the new image without making each replacement an unrelated manual change.

```mermaid
flowchart LR
    I["Baked v2 AMI"] --> V["Numbered template version"]
    V --> F["Instance refresh"]
    F --> H["Healthy v2 targets"]
    H --> T["HTTP release check"]
```

1. The **Baked v2 AMI** contains the JAR that reports release `v2`.
2. The **Numbered template version** references that exact AMI while inheriting the other launch settings.
3. The **Instance refresh** uses the new template version as its desired configuration and replaces older instances within its capacity and health settings.
4. **Healthy v2 targets** become eligible for traffic as they pass ALB checks; old targets are removed and drained during replacement.
5. The **HTTP release check** exercises the client path and confirms which release answered. Check fleet membership and refresh status as well, because one response proves only one target served it.

Do not set the group to `$Latest` as a shortcut. The following is the wrong deployment for this service: creating a template version later can change what a replacement launches, without updating the old fleet or starting a controlled rollout.

```bash
# Wrong: future launches follow a moving version.
aws autoscaling update-auto-scaling-group \
  --auto-scaling-group-name quote-api-asg \
  --launch-template 'LaunchTemplateName=quote-api-lt,Version=$Latest'
```

Instead, create a numbered version and pass it explicitly to the refresh. When desired capacity is two, `MinHealthyPercentage=100` and `MaxHealthyPercentage=150` let the refresh make room for one additional instance rather than deliberately dropping below the desired healthy capacity. That still depends on available capacity and quotas. It does not protect against an unrelated failure during the rollout.

```bash
V2=$(aws ec2 create-launch-template-version \
  --launch-template-name quote-api-lt --source-version 1 \
  --launch-template-data "{\"ImageId\":\"$AMI_V2\"}" \
  --query 'LaunchTemplateVersion.VersionNumber' --output text)

# Right: the refresh names the version to roll out.
REFRESH_ID=$(aws autoscaling start-instance-refresh \
  --auto-scaling-group-name quote-api-asg \
  --desired-configuration "LaunchTemplate={LaunchTemplateName=quote-api-lt,Version=$V2}" \
  --preferences 'MinHealthyPercentage=100,MaxHealthyPercentage=150,SkipMatching=true,AutoRollback=true' \
  --query InstanceRefreshId --output text)

aws autoscaling describe-instance-refreshes \
  --auto-scaling-group-name quote-api-asg --instance-refresh-ids "$REFRESH_ID"
```

During the refresh, a scale-out uses the desired configuration. After a successful refresh, that version becomes the group's configuration for subsequent launches. Automatic rollback can act on a failed refresh in this setup, but it cannot tell whether a `200` response contains the right price. Use the client's view to verify the release header and the business response.

```bash
ALB_DNS=$(aws elbv2 describe-load-balancers --load-balancer-arns "$ALB_ARN" \
  --query 'LoadBalancers[0].DNSName' --output text)
curl --fail --show-error --include "http://$ALB_DNS/quotes/SKU-42"
```

After the refresh succeeds, wait for all expected targets to be healthy. Then, on one authorized lab instance past its grace period, run `sudo systemctl stop quote-api`. An explicit stop does not trigger the unit's `Restart=on-failure` behavior. Watch the target become unhealthy, the ASG start a replacement without needing higher desired capacity, and the replacement become healthy. Keep sending occasional quote requests through the ALB during the drill. A request can fail before the ALB notices the stopped service, so observe that detection window rather than assuming replacement means zero errors.

Keep the budget visible. Two minimum instances incur compute costs even with no requests, and the ALB, disks, and AMI snapshots have their own costs. After the lab, stop test traffic and delete the lab group and its instances, then delete its load balancer, target group, and launch template. Terminate the disposable builder and remove images and snapshots that are no longer needed. In a real environment, retain the last known good image through the rollback window.

**Key points**
- Roll out a numbered image version with an instance refresh, not a moving template pointer.
- Verify both fleet health and the business response; neither is a substitute for the other.
- Prove replacement with a controlled instance failure before relying on it during an incident.
