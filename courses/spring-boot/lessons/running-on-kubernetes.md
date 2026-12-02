# Running on Kubernetes

Suppose your team runs four copies of a Spring Boot `orders` service on Kubernetes. Each copy runs in a Pod, the unit Kubernetes schedules. A Service gives those Pods one stable address, and an ingress controller routes public HTTP requests to them. In this teaching scenario, clients see a few `502 Bad Gateway` responses during each release, even though no application process crashes.

The team adds a restart check against `/actuator/health`, the application's aggregate health endpoint. Now a database interruption can make every Pod fail its traffic check. If the interruption lasts long enough to fail the restart check too, Kubernetes replaces healthy JVMs while the database is still recovering.

During a node upgrade, Kubernetes asks one Pod to stop. The team has allowed 30 seconds for termination, but that allowance is a deadline, not a promise to keep the process alive. If the web server closes before an active checkout finishes, the client still gets a reset connection.

The revised deployment separates the restart and traffic decisions. It also gives routing updates time to propagate before stopping the web server, and it leaves enough capacity to start a replacement before removing an old copy. These are intended outcomes, not results from a cluster test.

**Running Spring Boot on Kubernetes means configuring and testing the contract between the application and the cluster for when a Pod can receive traffic, when it must stop, and how much capacity remains while Pods are replaced.**

## The Rollout That Drops Requests

A Deployment manages interchangeable copies of an application and updates them when its Pod template changes. On a rolling update, it starts Pods with the new template and retires Pods with the old one. The control plane coordinates those changes; it does not carry your HTTP requests.

Kubernetes publishes Service backends in EndpointSlices, API objects that record endpoint addresses and conditions. When a Pod starts terminating, its endpoint can remain in an EndpointSlice with `terminating: true` and `ready: false`. The endpoint need not disappear for ordinary routing to stop selecting it.

The programs that route packets or requests apply those changes independently. In a cluster that uses kube-proxy, it updates Service forwarding on each node. An ingress controller may use Service forwarding or maintain its own list of backends. Neither design gives the JVM a signal that says every route has been updated.

```mermaid
flowchart TD
    A["Old Pod marked for deletion"] --> B["EndpointSlice update"]
    A --> C["Kubelet runs preStop"]
    B --> D["Routers update forwarding"]
    C --> E["Runtime signals JVM"]
```

1. **Old Pod marked for deletion** means the API server has recorded the deletion. That starts two paths that are not synchronized with each other.
2. **EndpointSlice update** records that the backend is terminating and no longer ready for ordinary traffic.
3. **Kubelet runs preStop** means the node agent invokes the configured hook before asking the container runtime to stop the process.
4. **Routers update forwarding** as they observe the endpoint change. They can do so before or after the JVM receives its stop signal.
5. **Runtime signals JVM** normally follows hook completion without waiting for routers. If the hook overruns the grace period, the kubelet can request a one-off two-second extension; the JVM is not guaranteed a full drain window.

If Tomcat stops accepting connections before an ingress controller stops selecting that Pod, the controller can send a request to a backend that no longer accepts it. A failed upstream connection can produce a `502`. When no backend is available, an ingress can instead return a `503`; the exact response depends on the controller and the failure.

A `preStop` delay leaves the application serving while routing changes propagate. It buys time; it does not confirm that routes changed or that clients stopped reusing connections. Spring Boot's graceful shutdown handles a different part of the problem: it stops accepting new work and gives requests already being processed a chance to finish. Use both only when your traffic path and measurements justify the delay.

**Key points**
- A terminating EndpointSlice entry can be unready without being removed.
- Routing convergence and container shutdown are separate processes with no acknowledgment between them.
- A `preStop` delay covers a measured routing window; graceful shutdown covers active requests.

## Probes That Tell the Truth

A probe is a check the kubelet runs against a container. A startup probe gives a new process time to initialize. Liveness decides whether repeated failures warrant restarting the container. Readiness decides whether the Pod should receive ordinary Service traffic. A failed readiness probe does not restart a container.

Spring Boot Actuator exposes health endpoints. The aggregate `/actuator/health` combines the health indicators enabled for the application, which can include a database indicator. This is the wrong target when a shared database interruption should neither restart the JVM nor make every replica withdraw from the Service.

```yaml
# Wrong: a shared dependency can take every replica out of rotation.
readinessProbe:
  httpGet:
    path: /actuator/health
    port: 8080
  periodSeconds: 5
```

Use `spring-boot-starter-webmvc` and `spring-boot-starter-actuator` for the example. This is the complete `application.yml` for its probe and shutdown settings. The example uses the same HTTP port for application traffic and probes so that a successful check exercises the application listener, not a separate management listener.

```yaml
# application.yml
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
        enabled: true
      group:
        liveness:
          include: livenessState
        readiness:
          include: readinessState
```

The `livenessState` and `readinessState` indicators report Spring Boot's application availability states. The explicit group membership keeps a database indicator out of both checks. It does not establish that the database is usable. If this Pod cannot serve any useful request without a dependency, decide deliberately whether to withdraw it or keep it in rotation and return a bounded failure. A shared dependency check has a different cost from a local check: all replicas can withdraw together.

```mermaid
flowchart TD
    A["Startup probe"] -->|"Passes"| B["Steady-state probes"]
    A -->|"Failure threshold"| C["Container restarted"]
    B --> D["Liveness probe"]
    B --> E["Readiness probe"]
    D -->|"Failure threshold"| C
    E -->|"Passes"| F["Eligible for Service traffic"]
    E -->|"Failure threshold"| G["Not eligible for new traffic"]
    G -->|"Later passes"| F
```

1. **Startup probe** gates the other probes. Once it passes, the kubelet moves to **Steady-state probes**. If it reaches its failure threshold first, the **Container restarted** path applies under the Deployment's restart policy.
2. **Steady-state probes** run the **Liveness probe** and **Readiness probe** independently. They answer different questions even if both use HTTP.
3. When the **Liveness probe** reaches its failure threshold, **Container restarted** means Kubernetes stops and restarts the container. The replacement process must pass startup again.
4. When the **Readiness probe** passes, the Pod becomes **Eligible for Service traffic** once Kubernetes propagates the readiness change and any other readiness conditions are met.
5. When the **Readiness probe** reaches its failure threshold, the Pod becomes **Not eligible for new traffic** after the routing update propagates. The process keeps running. A later pass can make it **Eligible for Service traffic** again.

Use a real application route to test the traffic outcome. The following application returns the serving Pod's name. That makes it possible to correlate test requests with particular Pods without adding a public administrative endpoint that can change readiness.

```java
package com.example.deploy;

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

    @GetMapping("/orders/ping")
    public String ping() {
        // Kubernetes supplies POD_NAME through the Deployment.
        return System.getenv().getOrDefault("POD_NAME", "local");
    }
}
```

`/orders/ping` can show where fresh requests land. Because it finishes quickly, it cannot prove that an active checkout survives shutdown. Use an existing representative request, or a bounded request in a disposable test deployment, to exercise that part of the contract.

**Key points**
- Startup gates liveness and readiness; readiness never restarts the container.
- Keep shared dependencies out of liveness and add them to readiness only with a clear reason.
- Probe success tests an availability condition, not whether a real request survives a rollout.

## Under the Hood

The port-opening sequence explains why Kubernetes distinguishes startup from readiness. `SpringApplication.run()` refreshes the servlet application context. The context creates embedded Tomcat in `onRefresh()`, but Boot removes its connectors during initialization. Constructing Tomcat is not the same as opening the socket.

The context then finishes constructing its remaining non-lazy singleton beans, the shared objects it manages. In `finishRefresh()`, the lifecycle processor starts lifecycle beans, including `WebServerStartStopLifecycle`. That starts the web server and restores the connectors, so the port can accept traffic. A process can still be unready after this point.

Boot publishes `LivenessState.CORRECT` after the context refresh, before running application runners. After the runners return, Boot publishes `ReadinessState.ACCEPTING_TRAFFIC`. The availability indicators read those states when the kubelet sends an HTTP request to the corresponding Actuator health group. The kubelet does not subscribe to Spring events; it observes the results on subsequent probe attempts.

In the Deployment in the next section, the startup probe uses the liveness group. It can therefore pass while an application runner is still working. That configuration catches a JVM that never finishes context refresh, but it does not enforce a deadline on runners that never return. If startup must fail when required initialization stalls, bound that work or choose a startup check that tests its completion.

Shutdown reverses the concern: stop admitting new work while keeping the components needed by existing requests alive. The following sequence uses the `server.shutdown` and `spring.lifecycle.timeout-per-shutdown-phase` settings in `application.yml`, and the `lifecycle.preStop` and `terminationGracePeriodSeconds` settings in `deployment.yml`.

```mermaid
sequenceDiagram
    participant KL as Kubelet
    participant RT as Runtime
    participant JVM as Java process
    participant HOOK as Spring Boot shutdown hook
    participant CT as Context
    participant TC as Tomcat
    KL->>RT: Run preStop
    RT-->>KL: Sleep finishes
    KL->>RT: Stop container
    RT->>JVM: Deliver SIGTERM
    JVM->>HOOK: Run registered shutdown hook
    HOOK->>CT: Close context
    participant LP as Lifecycle processor
    participant GS as WebServerGracefulShutdownLifecycle
    CT->>LP: onClose()
    LP->>GS: stop(Runnable)
    GS->>TC: shutDownGracefully(callback)
    TC->>TC: Pause connectors and check active requests
    TC-->>GS: Invoke drain callback on normal completion
    GS-->>LP: Invoke lifecycle completion callback
    LP->>TC: Stop server via WebServerStartStopLifecycle
    LP-->>CT: Finish lifecycle stopping
    CT-->>HOOK: Finish context close
```

1. **Kubelet** starts termination with the Pod's grace period already counting down. It asks **Runtime** to execute the `preStop` command. In this manifest that is `/bin/sh -c "sleep 5"`. The server keeps running during the delay.
2. When the sleep finishes, **Runtime** reports hook completion to **Kubelet**. **Kubelet** requests a container stop. With an image that uses `SIGTERM` and starts Java directly as its main process, **Runtime** delivers `SIGTERM` to Java.
3. The signal initiates JVM shutdown. The **Spring Boot shutdown hook** is a JVM shutdown-hook thread, not a Tomcat request thread. It closes the **Context**.
4. As the **Context** starts closing, Boot's web server application context changes the readiness state to `REFUSING_TRAFFIC`. The context then publishes a `ContextClosedEvent`. The endpoint controller's handling of a terminating Pod does not depend on that event or on one final successful probe.
5. The **Context** calls `DefaultLifecycleProcessor.onClose()`. The processor groups running lifecycle beans by phase, stops higher phases first, and honors bean dependency relationships. `WebServerGracefulShutdownLifecycle` requests graceful shutdown through `WebServer.shutDownGracefully(...)` before the later lifecycle phase that stops the web server.
6. **Tomcat** pauses its connectors and checks for active requests. The requests already being processed continue on server threads; the context-closing thread waits for lifecycle completion rather than processing those requests itself.
7. **Tomcat** reports the drain result through a callback on the normal completion path shown here. The lifecycle processor waits up to the configured phase timeout for completion callbacks. If the drain does not complete in time, shutdown proceeds; unfinished requests can be cut short when the server stops.
8. The **Context** stops later lifecycle phases and destroys singletons before returning to the **Spring Boot shutdown hook**. For example, a managed connection pool can close during bean destruction. Kubernetes records process termination; the hook returning does not imply an exit code of zero.

Spring Boot enables graceful shutdown by default. Keeping `server.shutdown: graceful` explicit documents what the Deployment expects. The 25 seconds in `application.yml` is a timeout **per lifecycle phase**, not a hard limit for all JVM shutdown work. Other phases, bean destruction, or other JVM shutdown hooks can make the time from `SIGTERM` to exit longer.

The manifest gives Kubernetes 45 seconds. After the five-second sleep and an illustrative full 25-second graceful-shutdown phase, 15 seconds remain for other shutdown work and margin. That is an allocation, not evidence that 45 seconds is sufficient. Measure the time to stop under representative load and leave room for slower shutdowns. When the container runs out of termination time, it can be forcibly killed.

### See It Yourself

In a disposable deployment, watch EndpointSlices in a separate terminal while deleting one named Pod. Use the Pod's configured grace period rather than overriding it. Start a representative request before deletion and continue sending requests through the usual ingress while the replacement starts.

```bash
kubectl get endpointslices \
  -l kubernetes.io/service-name=orders --watch -o yaml
```

```bash
kubectl get pods -l app=orders
kubectl delete pod "$POD_NAME" --wait=false
```

Set `POD_NAME` to one name from the first command in the second block. Attach `kubectl logs -f "$POD_NAME"` before deletion if you want to capture that process's final logs. Look for the endpoint's `ready` and `terminating` conditions, then compare ingress errors and the active request's outcome with the application logs. For an isolated JVM run where you can attach a debugger, set breakpoints in `DefaultLifecycleProcessor.onClose()` and `WebServerGracefulShutdownLifecycle.stop(Runnable)`. Do not use a paused debugger session to measure the drain duration.

**Key points**
- Tomcat is constructed before its port opens, and an open port does not mean Boot is ready.
- The context stops the graceful web-server phase before stopping the server itself.
- The Pod grace period includes `preStop`, all applicable shutdown phases, and any remaining exit work.

## Resources, Startup Time, and the Rollout

A resource request tells the scheduler what capacity to reserve for placing a container. A resource limit constrains what the container may use. The example requests half a CPU and `512Mi` of memory, and sets the memory limit to `512Mi`. These are example values, not sizing recommendations for an unmeasured service.

On Linux, HotSpot in Java 25 can use container limits when choosing the maximum heap. `-XX:MaxRAMPercentage=60` is a starting point for this example, not an exact heap size or protection against an out-of-memory kill. The heap must share the memory budget with class metadata, thread stacks, direct buffers, and other native allocations. A container can hit its memory limit even when the Java heap has free space. The flag `-XX:+ExitOnOutOfMemoryError` applies when the JVM encounters a Java out-of-memory error; it does not intercept a kill enforced outside the JVM.

This manifest assumes a shell is installed at `/bin/sh`, `sleep` is available, Java is the main process, and the image uses `SIGTERM` for ordinary stops. Replace `registry.example.com/orders:1.4.0` with an image you can pull. If your image has no shell, this exec hook is not suitable as written.

```yaml
# deployment.yml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders
spec:
  replicas: 4
  minReadySeconds: 10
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
      terminationGracePeriodSeconds: 45
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app: orders
      containers:
        - name: orders
          image: registry.example.com/orders:1.4.0
          ports:
            - name: http
              containerPort: 8080
          env:
            - name: POD_NAME
              valueFrom:
                fieldRef:
                  fieldPath: metadata.name
            - name: JAVA_TOOL_OPTIONS
              value: "-XX:MaxRAMPercentage=60 -XX:+ExitOnOutOfMemoryError"
          resources:
            requests:
              cpu: "500m"
              memory: "512Mi"
            limits:
              memory: "512Mi"
          startupProbe:
            httpGet:
              path: /actuator/health/liveness
              port: http
            periodSeconds: 2
            failureThreshold: 30
          livenessProbe:
            httpGet:
              path: /actuator/health/liveness
              port: http
            periodSeconds: 10
            failureThreshold: 3
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: http
            periodSeconds: 5
            failureThreshold: 2
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 5"]
```

The startup probe has a nominal budget of about 60 seconds after the container starts, based on `periodSeconds` times `failureThreshold`. This is not an exact deadline and does not cover scheduling or pulling the image. Size the budget from observed cold starts on production-sized nodes, including starts when several Pods compete for CPU. An overly short budget can trap healthy but slow processes in a restart loop.

`maxUnavailable: 0` tells the Deployment not to deliberately reduce available capacity during the rollout. `maxSurge: 1` allows one extra replica above the desired count during the update; terminating Pods may still consume resources while replacements start. `minReadySeconds: 10` requires a new Pod to remain ready for ten seconds before the Deployment counts it as available. It does **not** keep the Service from routing to that Pod during those ten seconds.

```mermaid
flowchart TD
    A["Four available replicas"] --> B["Create one surge Pod"]
    B --> C{"Surge Pod schedulable"}
    C -->|"No"| D["Rollout waits for capacity"]
    C -->|"Yes"| E["Startup and readiness pass"]
    E --> F["Ready for ten seconds"]
    F --> G["Retire one old Pod"]
```

1. **Four available replicas** is the starting state. **Create one surge Pod** uses the extra slot allowed by the rollout strategy without intentionally dropping an old replica first.
2. **Surge Pod schedulable** depends on available requested capacity and placement constraints. If it cannot be placed, **Rollout waits for capacity** while the old replicas remain.
3. If it can be placed, **Startup and readiness pass** makes the new Pod eligible for traffic. It can receive traffic before it counts as available to the Deployment.
4. **Ready for ten seconds** satisfies the Deployment's availability window. The controller can then **Retire one old Pod** and proceed with the rollout.

The zone constraint asks the scheduler to prefer an even spread across zones. `ScheduleAnyway` makes that preference soft, so it does not guarantee that losing a zone leaves enough replicas running. Check the actual placement and footprint. A hard rule has the opposite failure mode: a replacement can remain pending when the only available capacity is in the wrong zone.

The example leaves the CPU limit unset. A CPU limit can throttle work even if the node has spare capacity, including during JVM compilation or garbage collection. Without a limit the JVM can use spare CPU, but its performance still depends on contention and cluster policy. Setting memory request equal to limit does not make this Pod immune to eviction and does not, on its own, give it the `Guaranteed` quality-of-service class.

A PodDisruptionBudget limits voluntary evictions through the eviction API, such as a normal node drain. It does not govern Deployment rollouts, direct Pod deletes, or node failures. At four healthy matching Pods, this budget permits one eviction. If only three remain healthy, it can make a drain wait rather than push the service below the chosen floor.

```yaml
# pdb.yml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: orders
spec:
  minAvailable: 3
  selector:
    matchLabels:
      app: orders
```

A HorizontalPodAutoscaler adjusts the desired replica count from metrics. The following optional configuration needs the resource metrics API and uses CPU consumption as a percentage of the CPU request. With a `500m` request, a 65 percent target corresponds to average usage of about `325m` per Pod. CPU is a reasonable signal for CPU-bound work, but it can miss saturation when requests are mostly waiting on a dependency.

```yaml
# hpa.yml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: orders
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: orders
  minReplicas: 4
  maxReplicas: 12
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 65
```

When adopting the autoscaler, arrange for future Deployment updates not to reassert `spec.replicas: 4`. Otherwise a manifest reconciler can undo scaling decisions. Scaling adds capacity only after Pods are scheduled, started, and ready. It cannot absorb an instantaneous spike by itself, and it cannot help if the cluster has nowhere to put the new Pods.

**Key points**
- Set JVM heap headroom from observed container memory, not heap usage alone.
- `minReadySeconds` delays rollout progress, not traffic eligibility.
- Rollout strategy controls replacement; the PodDisruptionBudget controls voluntary eviction.
- CPU-based autoscaling depends on credible requests, available metrics, and scheduling capacity.

## What Running on Kubernetes Is NOT

```mermaid
flowchart LR
    A["Production symptom"] --> B["Slow downstream request"]
    A --> C["Shared database outage"]
    A --> D["Manifest drift"]
    B --> E["Bound the application call"]
    C --> F["Keep liveness local"]
    D --> G["Review rendered manifests"]
```

1. **Production symptom** is the starting point for deciding whether the problem belongs to the application, its dependencies, or the deployment configuration.
2. **Slow downstream request** leads to **Bound the application call**: set a request deadline rather than waiting for a readiness failure to solve the latency problem.
3. **Shared database outage** leads to **Keep liveness local**: restarting every JVM adds recovery work without repairing the database.
4. **Manifest drift** leads to **Review rendered manifests**: inspect what will reach the API server rather than assuming that two similar source files produce the same configuration.

### It is not a substitute for request deadlines

A readiness change does not cancel requests in flight. A call blocked on a downstream service can exhaust client patience or outlast the graceful-shutdown window. Set connection and response timeouts on downstream calls. Retry only operations that can safely be repeated and only while the caller's deadline permits. A client retry after a checkout connection reset can duplicate the operation if the first attempt committed before its response was lost.

### It is not a reason to restart on dependency failure

A database outage is rarely fixed by rebuilding a connection pool and warming a fresh JVM on every replica. Keep liveness local even when deciding that readiness needs a dependency check. The same dependency can affect the two decisions differently: taking traffic temporarily might be unwise, but restarting might make recovery harder.

### It is not about writing more YAML

A shared Deployment with a small set of environment-specific changes is easier to review than copied manifests that have drifted. Whether you use Kustomize overlays or another rendering tool, review the resources and lifecycle settings that Kubernetes will actually receive. Adding an abstraction without reviewing the rendered result can hide a bad probe path or a changed termination budget from every environment.

**Key points**
- Application deadlines and safe retries still matter when routing works correctly.
- Shared dependency failure is not evidence that the JVM should restart.
- Review the applied manifests, not just the templates that produce them.

## Putting It All Together

Give the Pods a Service so clients have a stable target. The selector matches the Deployment labels and the target port refers to `http`, the named container port. Use your existing ingress configuration to route to this Service when testing the public path.

```yaml
# service.yml
apiVersion: v1
kind: Service
metadata:
  name: orders
spec:
  selector:
    app: orders
  ports:
    - name: http
      port: 80
      targetPort: http
```

Deploy the example in a test namespace with the image reference replaced. The rollout command waits for the Deployment to report success; it says nothing about whether a client saw a reset during the update.

```bash
kubectl apply -f deployment.yml -f service.yml -f pdb.yml
kubectl rollout status deployment/orders --timeout=5m
```

```mermaid
flowchart LR
    A["Steady traffic through ingress"] --> B["Start a rolling update"]
    B --> C["Observe routing and exit"]
    C --> D["Compare client outcomes"]
    D --> E["Tune and repeat"]
```

1. **Steady traffic through ingress** establishes a baseline for response times and failures on the same path clients use. Keep some connections open and include requests long enough to overlap termination.
2. **Start a rolling update** by applying a new image or running `kubectl rollout restart deployment/orders`. The Deployment creates a replacement and eventually begins terminating an old Pod.
3. **Observe routing and exit** by correlating Pod conditions, EndpointSlice updates, ingress logs, and the application's last shutdown logs. Measure from deletion to the last request routed to the old Pod, and from `SIGTERM` to exit where your telemetry allows it.
4. **Compare client outcomes** against the baseline. Check resets, `502` and `503` responses, and tail latency, which is the latency seen by the slowest fraction of requests. Establish whether requests active at shutdown finished within their own deadlines.
5. **Tune and repeat** using the failure you observed. If stale routing outlasts `preStop`, investigate the routing path before increasing the delay. If valid requests are cut off after `SIGTERM`, review their deadlines, the drain phase, and the total termination budget together.

Test a node drain separately from the rolling update because it exercises the eviction budget. Also test a slow start and a shared dependency failure: a clean rollout does not show whether the startup window is long enough or whether the wrong dependency has slipped into liveness. These tests are acceptance checks to run in your environment, not results demonstrated by the configuration alone.

**Key points**
- Test the ingress path as well as the Pod endpoint; they prove different things.
- Validate rolling updates and node drains separately.
- Accept the configuration when client outcomes meet your criteria under representative load, not merely when the Pods report ready.
