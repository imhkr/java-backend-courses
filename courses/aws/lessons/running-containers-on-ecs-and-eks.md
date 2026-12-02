# Running Containers on ECS and EKS

The Orders team ships a Java API as a container image: a packaged application and its runtime. On a laptop, the API answers on port `8080`. In production, the team replaces a running copy during a release, and some customers get errors even though the new copy eventually starts.

The team discovers that three events happen at different times. The Java process starts, Spring Boot becomes ready to serve, and the load balancer starts sending requests to it. The old copy has a similar problem in reverse: it can receive traffic while it is trying to exit.

Amazon Elastic Container Service (ECS) and Amazon Elastic Kubernetes Service (EKS) both run containers on AWS. ECS gives the team AWS-native controls for keeping copies of an application running. EKS gives it a managed Kubernetes control plane: the API and controllers that turn deployment declarations into running workloads. Neither service can infer when the Orders API is safe to receive traffic or how long an in-flight request needs to finish.

The team keeps one image and makes the operating contract explicit: how much compute each copy gets, how traffic enters and leaves, and how the process stops. It then implements that contract in ECS and EKS without changing the application.

**Container orchestration is the continuous work of turning a declared workload into running, reachable containers and replacing them when they fail or change.**

## Choose the Operating Model

A *replica* is one running copy of the application. *Desired state* is what you ask the platform to maintain, such as two replicas of a specific image. A *reconciliation loop* repeatedly compares that declaration with what is running and acts on the difference. It is not a script that runs once.

In ECS, a *task definition* is the versioned blueprint for one or more containers that run together. A *task* is one instance of that blueprint. An *ECS service* maintains a desired number of tasks and rolls out changes to them. The tasks in this lesson run on AWS Fargate, which provides compute without requiring the team to provision or patch the underlying hosts.

In EKS, a *Pod* is the smallest unit Kubernetes places on compute; its containers share a network identity. A *Deployment* manages rollout history and uses a *ReplicaSet* to maintain Pod replicas. A *Kubernetes Service*, despite the similar name, does not maintain replicas. It gives clients a stable address for reaching changing Pods. The EKS example uses EC2 worker nodes, which are virtual machines that run Pods.

```mermaid
flowchart LR
    I["Orders image"] --> T["ECS task definition"]
    T --> S["ECS service"]
    S --> F["Fargate tasks"]
    I --> D["Kubernetes Deployment"]
    D --> R["ReplicaSet"]
    R --> P["Pods on EC2 workers"]
```
1. The **Orders image** supplies the application and Java runtime for both paths.
2. The **ECS task definition** describes how to run that image, including its compute, network, and logging settings.
3. The **ECS service** selects a task definition revision and maintains the requested number of **Fargate tasks**.
4. The **Kubernetes Deployment** describes the same image in a Pod template and manages updates to that template.
5. A **ReplicaSet** maintains the number of Pods for a particular template. Its **Pods on EC2 workers** run the application.

Choose ECS when the team wants to operate an AWS application without also owning Kubernetes conventions, add-ons, and upgrade coordination. Choose EKS when the Kubernetes API and ecosystem are already part of how the organization delivers software. For example, a platform team might already provide shared ingress, policy, and workload identity. Portability applies most directly to the manifests that use standard Kubernetes APIs; AWS load balancing and identity still require AWS-specific integration.

Fargate removes host administration from this ECS example. It does not remove task placement failures, subnet address limits, slow image pulls, or the need to size Java memory. On EKS, an available control plane does not imply available worker capacity. The Deployment may be accepted while its Pods wait for somewhere to run.

**Key points**
- An ECS service maintains tasks; a Kubernetes Deployment manages ReplicaSets that maintain Pods.
- A Kubernetes Service provides a stable network address, not a replica count.
- Choose the operating model your team can diagnose during a failed rollout.

## Build One Image and Run It Both Ways

The Orders API has one business endpoint and two health endpoints. *Liveness* asks whether restarting this instance is appropriate. *Readiness* asks whether this instance should receive requests. Keep a shared dependency, such as a database, out of liveness: restarting every healthy JVM will not restore a database.

Use a Maven project with Spring Boot `4.2.0`, Java `25`, and dependencies `spring-boot-starter-webmvc` and `spring-boot-starter-actuator`. Configure `spring-boot-maven-plugin` to build an executable JAR and set the Maven build’s final name to `orders`. That makes the package command produce `target/orders.jar`, the input to the image build.

```java
package com.example.orders;

import java.util.Map;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @GetMapping("/orders/status")
    public Map<String, String> status() {
        return Map.of("service", "orders", "status", "accepting requests");
    }
}
```

```yaml
# src/main/resources/application.yml
server:
  port: 8080
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
management:
  endpoint:
    health:
      probes:
        enabled: true
```

Spring Boot Actuator exposes `/actuator/health/liveness` and `/actuator/health/readiness`. In this application, readiness tracks the application's availability state. It does not prove that a real order can be written to storage. There is no database in the example, and the business endpoint is not a substitute for either health endpoint.

```dockerfile
# Dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/orders.jar /app/orders.jar
USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=60.0", "-jar", "/app/orders.jar"]
```

The JSON-array form of `ENTRYPOINT` runs Java directly rather than putting a shell between the container runtime and the Java process. The example allocates up to 60 percent of the available memory to the JVM's maximum heap under normal container-aware ergonomics. That is a starting point, not a memory guarantee. The JVM also needs memory for class metadata, compiled code, thread stacks, and native allocations. `EXPOSE` documents the listening port; it does not publish it.

For deployment, use an image *digest*, the content identifier returned by the registry, rather than a mutable tag, a name whose target can change. The following commands use an existing Amazon Elastic Container Registry (ECR) repository called `orders`. They build for Linux on x86-64, matching the ECS task and the EKS worker selection below. Authenticate the AWS CLI before running them.

```bash
set -eu

export AWS_REGION=us-east-1
export AWS_DEFAULT_REGION="$AWS_REGION"
account_id=$(aws sts get-caller-identity --query Account --output text)
registry="${account_id}.dkr.ecr.${AWS_REGION}.amazonaws.com"
export IMAGE_REPOSITORY="${registry}/orders"
release_tag=$(git rev-parse --short=12 HEAD)

mvn clean package
aws ecr get-login-password --region "$AWS_REGION" |
  docker login --username AWS --password-stdin "$registry"

docker build --platform linux/amd64 \
  --tag "${IMAGE_REPOSITORY}:${release_tag}" .
docker push "${IMAGE_REPOSITORY}:${release_tag}"

IMAGE_DIGEST=$(aws ecr describe-images \
  --region "$AWS_REGION" \
  --repository-name orders \
  --image-ids "imageTag=${release_tag}" \
  --query 'imageDetails[0].imageDigest' \
  --output text)
export IMAGE_DIGEST
```

Use unique release tags and prevent reassignment in ECR so that another push cannot change what the digest lookup resolves. Record the resolved digest with the release. If you build from a Git revision, build from a clean checkout: the revision in the tag does not account for uncommitted changes.

```mermaid
flowchart LR
    J["Maven JAR"] --> B["Docker build"]
    B --> E["ECR image"]
    E --> I["Image digest"]
    I --> T["Task definition revision"]
    I --> P["Deployment Pod template"]
```
1. **Maven JAR** is the executable artifact produced by `mvn clean package`. **Docker build** copies it into a Linux image with a Java runtime.
2. The push stores the result as an **ECR image**. Both platforms pull from the registry rather than building during a rollout.
3. The **Image digest** fixes which content to pull. Retain that content if you expect to roll back to it.
4. The **Task definition revision** and **Deployment Pod template** both reference the digest. The platforms use different workload declarations but run the same build.

### ECS: Register a Task and Update a Service

The example assumes an existing ECS service called `orders` in the `production` cluster. The service uses Fargate and an Application Load Balancer (ALB), which routes HTTP requests. Its *target group* is the set of destinations eligible for that routing. Configure the group with target type `ip`, health path `/actuator/health/readiness`, and traffic port `8080`. The ECS service must associate the group with container `orders` and that port. Use private subnets for the tasks, with a network path to ECR and CloudWatch Logs.

In Fargate with `awsvpc` networking, each task gets a network interface and private IP. The task's security group, a network traffic policy, should allow port `8080` from the ALB's security group rather than from the internet. The *execution role* gives ECS permission to perform tasks such as pulling the image and sending logs. The separate *task role* is the identity the Java code uses if it calls AWS APIs. This application does not need a task role.

```json
{
  "family": "orders",
  "requiresCompatibilities": ["FARGATE"],
  "networkMode": "awsvpc",
  "cpu": "512",
  "memory": "1024",
  "runtimePlatform": {
    "operatingSystemFamily": "LINUX",
    "cpuArchitecture": "X86_64"
  },
  "executionRoleArn": "${ECS_EXECUTION_ROLE_ARN}",
  "containerDefinitions": [
    {
      "name": "orders",
      "image": "${IMAGE_REPOSITORY}@${IMAGE_DIGEST}",
      "essential": true,
      "portMappings": [
        {"containerPort": 8080, "protocol": "tcp"}
      ],
      "stopTimeout": 45,
      "logConfiguration": {
        "logDriver": "awslogs",
        "options": {
          "awslogs-group": "/ecs/orders",
          "awslogs-region": "${AWS_REGION}",
          "awslogs-stream-prefix": "app"
        }
      }
    }
  ]
}
```

Save the template as `ecs-task.json`. Its task size is half a virtual CPU and 1 GiB of memory. Create the `/ecs/orders` log group beforehand and export `ECS_EXECUTION_ROLE_ARN` with the ARN of the role provisioned for the task. The update below uses the ECS rolling deployment controller. The health check grace period tells the ECS scheduler to ignore unhealthy load balancer and container health checks for a new task during that window. It does not make the ALB treat that task as healthy.

```bash
task_definition=$(envsubst < ecs-task.json |
  aws ecs register-task-definition \
    --cli-input-json file:///dev/stdin \
    --query 'taskDefinition.taskDefinitionArn' \
    --output text)

aws ecs update-service \
  --cluster production \
  --service orders \
  --task-definition "$task_definition" \
  --desired-count 2 \
  --health-check-grace-period-seconds 60 \
  --deployment-configuration '{
    "minimumHealthyPercent": 100,
    "maximumPercent": 200,
    "deploymentCircuitBreaker": {"enable": true, "rollback": true}
  }'

aws ecs wait services-stable --cluster production --services orders
```

Here the *deployment circuit breaker* can fail a rollout that cannot reach a steady state and roll back when a completed deployment is available. The waiter checks service stability, not that your intended revision won. After waiting, read the service's deployments and confirm the primary deployment uses the ARN you just registered.

### EKS: Apply a Deployment and Service

The example assumes `kubectl` is configured for the intended EKS cluster, the `orders` namespace exists, and matching EC2 workers can pull from ECR. A *probe* is a check run by the node agent. A startup probe gives a slow boot time before the node begins running readiness and liveness probes. CPU and memory *requests* are the resources Kubernetes uses for placement; *limits* cap runtime consumption. CPU limits can cause throttling, while exceeding a memory limit can get a process killed.

```yaml
# orders-k8s.yml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders
  namespace: orders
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
      nodeSelector:
        kubernetes.io/os: linux
        kubernetes.io/arch: amd64
      automountServiceAccountToken: false
      terminationGracePeriodSeconds: 45
      containers:
        - name: orders
          image: "${IMAGE_REPOSITORY}@${IMAGE_DIGEST}"
          ports:
            - name: http
              containerPort: 8080
          resources:
            requests:
              cpu: "500m"
              memory: "1Gi"
            limits:
              cpu: "1"
              memory: "1Gi"
          startupProbe:
            httpGet:
              path: /actuator/health/liveness
              port: http
            periodSeconds: 5
            failureThreshold: 12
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
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
---
apiVersion: v1
kind: Service
metadata:
  name: orders
  namespace: orders
spec:
  selector:
    app: orders
  ports:
    - name: http
      port: 80
      targetPort: http
```

The Deployment can surge by one non-terminating Pod and does not deliberately reduce available replicas below two. Terminating Pods can still consume resources until they exit, so more than three Pods can temporarily exist. If the cluster cannot place the extra Pod, that choice trades rollout speed for availability. The Service defaults to `ClusterIP`: it provides a stable address inside the cluster, not an internet-facing endpoint. Add an ingress layer only if the application needs external HTTP access; on AWS, that layer has its own routing and target health to verify.

```bash
envsubst < orders-k8s.yml | kubectl apply -f -
kubectl -n orders rollout status deployment/orders --timeout=5m
kubectl -n orders port-forward service/orders 8080:80
```

In another terminal, run `curl --fail http://localhost:8080/orders/status`. Port forwarding to a Service selects a backing Pod and forwards to its target port. It is a smoke test of that Pod, not a test of the normal in-cluster Service data path or of an external load balancer.

**Key points**
- Promote a digest, not a tag that can be reassigned.
- Keep liveness and readiness separate, and leave room for JVM memory outside the heap.
- ECS routes through an ALB target group here; the EKS manifest exposes only an internal Service.

## Under the Hood

### ECS: From a Task Definition to a Routed Request

`aws ecs register-task-definition` stores a new task definition revision. It does not start a JVM. `aws ecs update-service` changes the revision that the service should run. The service scheduler compares the desired deployment with the observed tasks and requests replacements within the configured rollout bounds. With two desired tasks, `minimumHealthyPercent: 100` and `maximumPercent: 200` let the service keep two healthy tasks while it starts up to two replacements, provided capacity is available.

```mermaid
sequenceDiagram
    participant CLI as CLI
    participant ECS as ECS
    participant F as Fargate task
    participant J as Orders JVM
    participant G as ALB target group
    participant L as ALB
    CLI->>ECS: Register task revision
    CLI->>ECS: Update service
    ECS->>F: Launch replacement
    F->>J: Start Java process
    ECS->>G: Register task IP and port
    loop Configured health checks
        L->>J: Probe readiness at task IP and port
        J-->>L: Return health status if reachable
    end
    L->>J: Route request after target becomes healthy in normal routing
```
1. The **CLI** registers the task revision with **ECS**. The revision records the image digest and runtime settings.
2. The **CLI** updates the service in **ECS**, making that revision the deployment target.
3. **ECS** requests a replacement **Fargate task**. It needs placement capacity, a subnet address, and access to the registry before the container can run.
4. The **Fargate task** starts the **Orders JVM** with the image's entrypoint. Starting the process does not make the application ready.
5. After the containers start, while the task is `ACTIVATING`, **ECS** registers the task IP and port with the **ALB target group**. The JVM may still be booting, so registration does not imply that the application is ready.
6. The **ALB** checks readiness by calling the configured HTTP path on the **Orders JVM**. An early check can fail to connect or return an unhealthy response.
7. The **Orders JVM** returns a successful health response once Spring Boot accepts traffic. The **ALB** uses the configured health checks to decide whether the target is healthy.
8. The **ALB** routes a request to a healthy **Orders JVM** in the normal case. The request goes to the task IP and port, not through the ECS API.

Inside the JVM, `SpringApplication.run` refreshes the Spring application context. The servlet context creates embedded Tomcat in `onRefresh()`, but removes its connectors. Later, after singleton beans have been built, `WebServerStartStopLifecycle` starts during `finishRefresh()` and opens the listening port. A listening socket still does not mean startup runners have finished. After the runners finish and the application-ready event is published, Boot changes readiness to `ReadinessState.ACCEPTING_TRAFFIC`.

When an HTTP request reaches Tomcat, a request-processing thread invokes Spring MVC's `DispatcherServlet`. It selects the mapping for `/orders/status` and invokes `OrdersApplication.status()`. The response body is written as JSON. Neither the ECS scheduler nor the ALB runs this Java code, and a busy request-processing path can also delay the Actuator responses that share it.

### EKS: From an API Object to a Ready Endpoint

`kubectl apply` sends declarations to the Kubernetes API server. After authorization, validation, and admission, the API server persists the objects in `etcd`, the control plane's backing store. A Deployment is stored data, not an instruction for the API server to create a process synchronously. Controllers watch changes to objects and reconcile them separately. You can therefore get a successful apply while no new JVM is running.

```mermaid
sequenceDiagram
    participant A as API server
    participant C as Controllers
    participant S as Scheduler
    participant K as Kubelet
    participant J as Orders JVM
    A-->>C: Publish Deployment change
    C->>A: Create ReplicaSet and Pods
    A-->>S: Publish unassigned Pod
    S->>A: Bind Pod to worker
    A-->>K: Publish assigned Pod
    K->>J: Start container via runtime
    K->>J: Check readiness over HTTP
    J-->>K: Return ready
    K->>A: Report Pod Ready
    C->>A: Update EndpointSlice
```
1. The **API server** publishes the stored Deployment change to **Controllers** watching it.
2. The Deployment controller creates or reuses a ReplicaSet that matches the desired Pod template and reconciles its replica count through the **API server**. The ReplicaSet controller separately creates **Pods** as needed through the same API.
3. The **API server** publishes an unassigned Pod. The **Scheduler** watches for these Pods and considers eligible workers, including whether each has enough requested CPU and memory available.
4. The **Scheduler** binds the Pod to a worker through the **API server**. It does not pull the image or execute Java.
5. The worker's **Kubelet**, the node agent, sees its assigned Pod through the **API server**.
6. The **Kubelet** uses the container runtime through the Container Runtime Interface, the standard boundary for managing containers on a node. The runtime pulls the image if needed and starts the container's **Orders JVM**. Pod networking supplies its address.
7. After startup succeeds, the **Kubelet** checks the **Orders JVM** over HTTP on the Pod IP. This path does not go through the Kubernetes Service.
8. The **Orders JVM** returns ready when it can accept traffic.
9. The **Kubelet** reports **Pod Ready** through the **API server**. If checks subsequently fail, the reported status can change again without a new deployment.
10. Among the **Controllers**, the EndpointSlice controller updates the Service's **EndpointSlice** objects through the **API server**. These objects hold backend addresses, ports, and conditions such as readiness.

A node component such as `kube-proxy` watches Services and EndpointSlices and programs forwarding rules for the Service's virtual IP. A client calling the `orders` Service reaches an eligible Pod through those rules; the API server is not a proxy on that request path. Changes to readiness are observed and propagated asynchronously. A response from a probe is not an atomic update to routing everywhere, and existing connections do not simply disappear when an endpoint stops being eligible for new traffic.

### See It Yourself

Watch a rollout in one terminal while applying the new revision in another. In ECS, compare task state with target health. In EKS, compare the Pod's assignment and readiness with its EndpointSlice entry. Set `ORDERS_TARGET_GROUP_ARN` to the provisioned target group ARN before running the ALB command.

```bash
aws ecs describe-services --cluster production --services orders \
  --query 'services[0].{Deployments:deployments,Events:events[0:5]}'

aws elbv2 describe-target-health \
  --target-group-arn "$ORDERS_TARGET_GROUP_ARN"

kubectl -n orders get pods -l app=orders -o wide --watch
```

```bash
kubectl -n orders get endpointslices \
  -l kubernetes.io/service-name=orders -o yaml --watch
```

A running ECS task can still be an unhealthy ALB target. An EKS Pod in `Running` phase can still be unready. To see where Java spends its time, use the application logs for Spring Boot and Tomcat startup, then compare the time those messages appear with the health transitions.

**Key points**
- Registration and apply change desired state; other components start the containers.
- A process start, a listening socket, and readiness are separate milestones.
- Schedulers and API servers coordinate workloads; they are not in the HTTP request path.

## Design for a Slow Start and a Busy Stop

A *rolling update* replaces replicas in batches while keeping service capacity available. It consumes extra capacity at precisely the moment you need the old capacity to keep serving. For ECS, check Fargate capacity, subnet addresses, and the registry path. For EKS, check schedulable node resources and Pod addresses. The old replicas also need enough CPU and memory to handle the current load if new replicas take longer than expected to become ready.

Capacity is also a JVM issue. A tight CPU limit can slow class loading, compilation, and request handling during startup. Increasing a probe budget may prevent needless restarts, but it will not make a CPU-starved process faster. If the application is killed for exceeding a memory limit, compare total process memory with the limit, not just used heap. The heap setting in the example reserves headroom; only measurements under representative load tell you whether it is enough.

```mermaid
flowchart LR
    U["Rollout starts"] --> C{"Spare capacity?"}
    C -->|"No"| W["Keep old replicas"]
    C -->|"Yes"| N["Start replacement"]
    N --> H{"Replacement ready?"}
    H -->|"No"| Q["Inspect startup or health"]
    H -->|"Yes"| D["Retire an old replica"]
    D --> X["Verify traffic and exit"]
```
1. **Rollout starts** when you select a new revision. **Spare capacity?** asks whether the platform can place a replacement without reducing the configured availability.
2. If the answer is no, **Keep old replicas** preserves serving capacity under the settings shown. Inspect placement failures rather than assuming application startup is at fault.
3. If capacity is available, **Start replacement** runs the new image and lets the JVM boot.
4. **Replacement ready?** asks whether the platform has observed the required health, not whether the process merely exists.
5. If it has not, **Inspect startup or health** means separating registry access, JVM startup, and unsuccessful HTTP checks before changing timeouts.
6. If the replacement is ready and available to the rollout controller, **Retire an old replica** removes one of the previous copies.
7. **Verify traffic and exit** means checking both what clients saw and how the retired process stopped. A completed rollout alone cannot tell you whether requests were dropped.

### Give Shutdown a Budget

*Draining* means stopping new traffic from reaching a retiring replica while giving existing work time to finish. The ALB target group's deregistration delay governs its draining window. The ECS task's `stopTimeout` governs the wait between the container stop signal and forced termination. These are different clocks. Tune the target group for your requests and connections rather than assuming that a longer Java shutdown timeout also changes load balancer behavior.

On Kubernetes, Pod deletion causes the control plane to update endpoint conditions and the kubelet to begin termination. Those paths can proceed concurrently. Do not assume that all node forwarding rules have converged before Java receives `SIGTERM`, the normal request to stop the process. If you add a `preStop` hook, Kubernetes counts its runtime inside the Pod's termination grace period; it does not grant a second budget. Measure last-request failures before adding a delay, and leave time for Spring Boot after any hook finishes.

This is the wrong entrypoint: Java runs as a child of a shell that is not set up to forward the stop signal.

```dockerfile
# The shell is PID 1.
ENTRYPOINT ["sh", "-c", "java -jar /app/orders.jar & wait"]
```

Use the direct invocation instead. Here *PID 1* is the first process inside the container's process namespace, and the container runtime can signal Java directly.

```dockerfile
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=60.0", "-jar", "/app/orders.jar"]
```

On `SIGTERM`, the JVM runs its shutdown hooks. Spring closes the context and stops the embedded web server gracefully. In the example, Boot has `25s` for a shutdown phase and the platform allows `45s` before it can forcibly stop the process. A phase timeout is not a cap on the entire shutdown. Other phases, resource cleanup, or a Kubernetes hook can consume the remaining time. A forced kill does not run the remaining hooks, so application correctness must not depend on a shutdown hook finishing.

**Key points**
- A rollout that preserves availability needs spare placement and serving capacity.
- Target draining, process termination, and Spring lifecycle phases have different timers.
- Test shutdown with real traffic; verify client errors and process exit separately.

## What Container Orchestration Is NOT

```mermaid
flowchart LR
    O["Orchestrator"] --> P["Replica replacement"]
    P --> A["Request safety stays in the app"]
    P --> H["Health policy stays with the workload"]
    P --> R["Release identity stays with delivery"]
```
1. The **Orchestrator** performs **Replica replacement** when declared state changes or a replica fails.
2. **Request safety stays in the app** because the orchestrator cannot tell whether a request committed its work before a connection closed.
3. **Health policy stays with the workload** because only the workload owner knows which failures justify withholding traffic or restarting a process.
4. **Release identity stays with delivery** because a replica declaration can name either immutable content or a tag that changes. The platform does not make that decision for you.

### Not a Guarantee That Every Request Finishes

A process can crash or be killed before a response reaches the client. For an order-creation endpoint, use an *idempotency key*: a client-provided identifier that lets a retried operation return the original result rather than create a second order. Persist that identifier with the effect. Graceful shutdown lowers disruption during planned stops, but cannot settle whether an interrupted write committed.

### Not One Health Check for Every Decision

This fragment is wrong for liveness. The general Actuator health endpoint can include auto-configured indicators for dependencies such as a database. If a database outage makes that endpoint unhealthy, nodes can restart replicas that were functioning as designed.

```yaml
livenessProbe:
  httpGet:
    path: /actuator/health # Wrong: general health can include dependency checks.
    port: http
```

Use the liveness group for restart decisions and the readiness group for traffic decisions. Decide separately whether a dependency outage should take a replica out of service. If the dependency is shared and every replica becomes unready at once, the application may lose the chance to return a useful error or serve work that does not need that dependency.

```yaml
livenessProbe:
  httpGet:
    path: /actuator/health/liveness # Restart only for an instance-level failure.
    port: http
readinessProbe:
  httpGet:
    path: /actuator/health/readiness # Decide whether this instance takes traffic.
    port: http
```

### Not a Reproducible Release by Itself

Publishing a new `latest` tag does not change a Kubernetes Pod template that already says `latest`. It also does not register a new ECS task definition revision or update an ECS service. Even forcing a rollout with a mutable tag leaves you without a reliable record of which bytes the tag identified at the time.

```yaml
image: "${IMAGE_REPOSITORY}:latest" # Wrong: this string can name different content.
```

```yaml
image: "${IMAGE_REPOSITORY}@${IMAGE_DIGEST}" # This identifies the promoted content.
```

Rollback also has a boundary: replacing Java containers does not reverse a database migration or undo a message already sent. If adjacent versions share state, keep changes compatible with both during the rollout and its rollback window.

**Key points**
- Replacing a replica does not tell the client whether its last write committed.
- Restart criteria and traffic criteria answer different questions.
- An image rollback restores executable content, not external state.

## Putting It All Together

Suppose the Orders team releases a new version that starts more slowly after adding a cache. The tested image digest goes into a task definition revision or a Pod template. The team watches placement first: if nothing has been assigned, there is no reason to tune a Java probe. Once Java starts, the team watches readiness and then uses the real client path to verify that requests reach the new version.

```mermaid
flowchart LR
    D["Tested digest"] --> R["Rollout"]
    R --> H["Observed readiness"]
    H --> T["Client path check"]
    T --> Q{"Release healthy?"}
    Q -->|"Yes"| K["Keep revision"]
    Q -->|"No"| B["Restore known revision"]
```
1. **Tested digest** identifies the exact image. **Rollout** asks the platform to replace running copies with that image.
2. **Observed readiness** confirms that replacements are eligible to serve. If placement or startup stalls, investigate that stage before testing traffic.
3. **Client path check** sends a request through the normal route, such as the ECS ALB or the EKS Service from an in-cluster client.
4. **Release healthy?** combines rollout state with what clients see, including errors during handoff and whether latency remains acceptable.
5. If the answer is yes, **Keep revision** records the revision and digest as the known-good release.
6. If the answer is no, **Restore known revision** returns to a previously verified workload declaration, then repeats the health and client checks.

On ECS, the ALB check covers the client routing layer as well as Java startup. On EKS, verify a call from inside the cluster to the Service address; if you also expose it externally, test that route too. Keep a previous ECS task definition ARN and the previous rendered Kubernetes manifest in your release records. Restoring the rendered manifest gives you a specific image and configuration rather than assuming that the most recent prior revision is the one you want.

```bash
# ECS: select the previously verified task definition.
aws ecs update-service --cluster production --service orders \
  --task-definition "$PREVIOUS_TASK_DEFINITION_ARN"
aws ecs wait services-stable --cluster production --services orders
```

```bash
# EKS: reapply the previously verified manifest with its digest.
kubectl apply -f orders-previous.yml
kubectl -n orders rollout status deployment/orders --timeout=5m
```

If the next release is slow, look for the first missing transition: placed, started, ready, routed, or drained. In ECS, start with service events and target health. In EKS, start with Pod events, probe results, and EndpointSlices. That order saves you from tuning HTTP health checks for an image that never pulled, or resizing the JVM when the failure is at the load balancer.

**Key points**
- Verify the intended digest, the platform's observed state, and the real client path.
- Keep a known-good workload declaration and make sure its image remains available.
- Diagnose the first missing transition rather than increasing every timeout.
