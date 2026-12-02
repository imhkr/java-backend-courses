# ConfigMaps

The team running a Java shipping quote service has one container image for staging and another for production. The code is identical. The only difference is a setting: staging uses the carrier’s test endpoint, and production uses its live endpoint. A change to either endpoint requires another image build, even though no Java code changed.

The team wants to promote the same image through both environments. It needs Kubernetes to supply the endpoint when it starts the application. It also needs a reliable answer to a second question: when someone changes the endpoint, which running instances pick up the change?

Kubernetes offers two common ways to deliver the setting. An environment variable is a name and value given to a process when it starts. A mounted file is a file Kubernetes makes visible at a path inside the container. Updating the object that supplies those values does not make the two delivery methods behave the same way.

The team ends up treating the endpoint as a startup setting. Each release names the exact configuration it needs, and Kubernetes replaces the running instances when that name changes. The image stays the same. The team can tell which instances use which endpoint, and a rollback can select the previous configuration.

**A ConfigMap is a named Kubernetes API object that stores non-secret configuration for workloads to consume as environment variables or files.**

## Separate the Image From the Setting

A container image packages the application and what it needs to start. A Pod is the Kubernetes unit that runs one or more containers. A Deployment manages a set of Pods from a template, which is the specification used to create each new Pod. The image and the reference to a ConfigMap both belong in that template, but they can change independently.

A namespace scopes names within a cluster. A Pod can refer to a ConfigMap in its own namespace, not to one in another namespace. You can therefore run the same image in staging and production with different settings, without letting a production Pod accidentally mount staging’s ConfigMap by name.

```mermaid
flowchart LR
    Image["Quote image"] --> Stage["Staging Pod"]
    Image --> Prod["Production Pod"]
    StageConfig["Staging ConfigMap"] --> Stage
    ProdConfig["Production ConfigMap"] --> Prod
```
1. The **Quote image** supplies the same Java application to the **Staging Pod** and the **Production Pod**.
2. The **Staging ConfigMap** supplies the test carrier endpoint to the **Staging Pod** from the staging namespace.
3. The **Production ConfigMap** supplies the live carrier endpoint to the **Production Pod** from the production namespace.

A ConfigMap has two optional payload fields. `data` holds text strings. `binaryData` holds bytes represented as base64 in the API manifest; when mounted as files, the bytes are decoded. The same key cannot appear in both fields. Base64 is an encoding, not a way to conceal information. Use `data` for values such as URLs or the full contents of a text configuration file.

The example uses the `shipping` namespace. Create it once in a disposable cluster or use an existing namespace you control:

```bash
kubectl create namespace shipping
```

Save the following as `quote-config-v1.yaml`. A manifest is a YAML document describing an API object you want Kubernetes to store. Quote values that look like numbers or booleans because `data` expects strings.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: quote-config-v1
  namespace: shipping
immutable: true
data:
  carrier-base-url: "https://sandbox.carrier.example"
  config-revision: "v1"
```

The endpoint is a placeholder. This service reports which endpoint it would use; it does not call the carrier. The `config-revision` value gives you a harmless way to identify the configuration loaded by a particular process. `immutable: true` prevents changes to the payload after creation. To change the endpoint, create another ConfigMap rather than editing this one.

A ConfigMap is limited to 1 MiB of data. Keep it small even when you have room to spare. A few settings make a useful configuration object; a large reference dataset makes startup depend on distributing that dataset through the Kubernetes control plane. Use an artifact, object storage, or a database when the data is large or needs its own access and update model.

**Key points**
- Keep the application image independent of environment-specific values.
- A Pod and the ConfigMap it references must be in the same namespace.
- Use `data` for text and `binaryData` for bytes, not for confidentiality.
- An immutable ConfigMap’s payload is fixed for the lifetime of the object. Use a new name for each payload and never reuse a versioned name.

## Wire It Into a Java Service

The service needs two startup settings: the carrier base URL and the configuration revision. Use explicit key references so the Deployment shows exactly which values the Java process receives. A ConfigMap key does not have to match the application’s property name.

```mermaid
flowchart LR
    Map["ConfigMap keys"] --> Env["Environment variables"]
    Env --> Props["Spring properties"]
    Props --> Endpoint["Quote settings endpoint"]
```
1. **ConfigMap keys** store `carrier-base-url` and `config-revision` as text.
2. **Environment variables** named `CARRIER_BASE_URL` and `QUOTE_CONFIG_REVISION` receive those values when Kubernetes creates the container.
3. **Spring properties** named `quotes.carrier-base-url` and `quotes.config-revision` resolve the two variables through placeholders in `application.yml`.
4. The **Quote settings endpoint** returns the validated startup values so you can check what a specific Pod is using.

Use Spring Boot’s `spring-boot-starter-webmvc` for the HTTP endpoint. Place the configuration in `src/main/resources/application.yml`. A placeholder such as `${CARRIER_BASE_URL}` tells Spring to resolve a value from its configuration sources. There is no fallback endpoint: a deployment error should not send traffic to the wrong carrier.

```yaml
spring:
  application:
    name: quote-service
quotes:
  carrier-base-url: "${CARRIER_BASE_URL}"
  config-revision: "${QUOTE_CONFIG_REVISION}"
```

Put the application entry point in `QuoteApplication.java` and the controller in `QuoteSettingsController.java`. The controller receives both values through its constructor. It rejects a URL without an HTTPS scheme or a host, and stores the results in final fields. The endpoint exposes only the two non-secret values deliberately chosen for this exercise.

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

import java.net.URI;
import java.util.Map;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class QuoteSettingsController {
    private final URI carrierBaseUrl;
    private final String configRevision;

    public QuoteSettingsController(
            @Value("${quotes.carrier-base-url}") String carrierBaseUrl,
            @Value("${quotes.config-revision}") String configRevision) {
        URI endpoint = URI.create(carrierBaseUrl);
        if (!"https".equalsIgnoreCase(endpoint.getScheme()) || endpoint.getHost() == null) {
            throw new IllegalArgumentException("Expected an HTTPS carrier URL with a host");
        }
        if (configRevision.isBlank()) {
            throw new IllegalArgumentException("Expected a nonblank configuration revision");
        }
        this.carrierBaseUrl = endpoint;
        this.configRevision = configRevision;
    }

    @GetMapping("/quote-settings")
    public Map<String, String> settings() {
        return Map.of(
                "carrierBaseUrl", carrierBaseUrl.toString(),
                "configRevision", configRevision);
    }
}
```

Save this workload as `quote-deployment.yaml`. Replace `registry.example.com/shipping/quote-service:1.0.0` with a container image containing the application that your cluster can pull. Each `configMapKeyRef` is required by default. If the ConfigMap or a referenced key is missing, Kubernetes will not start the container with a silently missing required value.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: quote-service
  namespace: shipping
spec:
  replicas: 2
  selector:
    matchLabels:
      app: quote-service
  template:
    metadata:
      labels:
        app: quote-service
    spec:
      containers:
        - name: quotes
          image: registry.example.com/shipping/quote-service:1.0.0
          ports:
            - name: http
              containerPort: 8080
          env:
            - name: CARRIER_BASE_URL
              valueFrom:
                configMapKeyRef:
                  name: quote-config-v1
                  key: carrier-base-url
            - name: QUOTE_CONFIG_REVISION
              valueFrom:
                configMapKeyRef:
                  name: quote-config-v1
                  key: config-revision
          readinessProbe:
            httpGet:
              path: /quote-settings
              port: http
```

A readiness probe is a check that determines whether a container is ready to receive traffic. Here it verifies that the HTTP server can answer after the controller has been constructed with valid settings. It does not prove the carrier endpoint is reachable or correct for production.

You can also import every text key from a ConfigMap using `envFrom`. That works well when the entire map is intentionally designed as one application’s environment. For two required inputs, explicit references show what is required, preserve names like `CARRIER_BASE_URL`, and prevent unrelated keys added to the map from becoming new process inputs.

```bash
kubectl apply -f quote-config-v1.yaml
kubectl apply -f quote-deployment.yaml
kubectl rollout status deployment/quote-service -n shipping --timeout=120s
kubectl port-forward -n shipping deployment/quote-service 8080:8080
```

Run `curl` in another terminal while the port-forward is running. Port forwarding sends traffic from your local port to one selected Pod; it does not sample every replica.

```bash
curl --fail --silent --show-error http://localhost:8080/quote-settings
```

Check that the response contains `configRevision` set to `v1` and `carrierBaseUrl` set to `https://sandbox.carrier.example`. If the rollout times out, inspect the Pods before changing the timeout. An image-pull problem, a missing ConfigMap key, and a Java startup failure require different fixes.

**Key points**
- Use `configMapKeyRef` to name and require individual startup settings.
- Validate application-specific values in Java; Kubernetes does not validate URL semantics.
- A readiness check confirms this service can answer, not that the carrier works.
- A port-forward to a Deployment inspects one selected Pod, not the entire fleet.

## Under the Hood

The two delivery paths share an API object, then diverge on the node. The Kubernetes API server accepts and serves objects such as Deployments, Pods, and ConfigMaps. Controllers compare the desired state recorded in those objects with the actual state and act on differences. A ReplicaSet is the object a Deployment uses to maintain a set of Pods from a particular template. The scheduler assigns an unscheduled Pod to a node. The kubelet is the agent on that node responsible for getting the Pod’s containers running.

```mermaid
sequenceDiagram
    participant API as API server
    participant Deploy as Deployment controller
    participant Replica as ReplicaSet controller
    participant Sched as Scheduler
    participant Node as Kubelet
    participant Manager as Kubelet ConfigMap manager
    participant Run as Runtime
    participant App as JVM
    Deploy->>API: Create ReplicaSet from Deployment template
    Replica->>API: Create Pods from ReplicaSet template
    Sched->>API: Bind Pod to a node
    API-->>Node: Assigned Pod becomes visible
    opt Pod uses a ConfigMap volume
        Node->>Manager: Look up ConfigMap for the volume
        Manager-->>Node: Return ConfigMap from local state or API
        Note over Node: Prepare volume files on the node
    end
    opt Container uses configMapKeyRef
        Node->>Manager: Look up ConfigMap while building environment
        Manager-->>Node: Return ConfigMap from local state or API
    end
    Node->>Run: Create container with env and mount information
    Node->>Run: Start container
    Run->>App: Launch Java process
```
1. The **Deployment controller** creates a ReplicaSet from the Deployment template. The **ReplicaSet controller** creates Pods from the ReplicaSet template. The **Scheduler** records each Pod’s node assignment through the **API server**.
2. The assigned Pod becomes visible to the **Kubelet** through the **API server**. The Pod spec carries the ConfigMap name and any explicitly selected keys, not their values. A whole-volume reference need not list keys.
3. If the Pod uses a ConfigMap volume, the **Kubelet** looks up the object through its **ConfigMap manager** and prepares the volume files before creating the container. The manager may already have the object from an earlier API response or watch.
4. If the container uses `configMapKeyRef`, the **Kubelet** looks up the referenced object through the same manager while building the container environment. This lookup need not make a new API request.
5. The **Kubelet** asks the container **Runtime** to create the container with the resolved environment and mount information.
6. The **Kubelet** asks the **Runtime** to start the container after creation.
7. The **Runtime** launches the Java application. The **JVM** starts with the process environment and sees any mounted files at their configured container paths.

### When You Write `configMapKeyRef`

Applying the ConfigMap and applying the Deployment are separate API operations. The API server validates each object’s structure, but the Deployment does not require the named ConfigMap to exist merely to be accepted. The lookup is a kubelet operation for the Pod. That split lets you submit related resources independently, but it means an accepted Deployment is not proof that its containers can start.

When preparing a container, the kubelet builds its environment. For each explicit `configMapKeyRef`, it looks up the key in the object’s `data` map, a mapping from strings to strings. It gets the ConfigMap through its manager if it has not already retrieved that object while building this container’s environment. Then it assigns the result to the container variable named in `env`. It passes those environment entries to the runtime through the Container Runtime Interface, the interface between the kubelet and the container runtime.

The kubelet needs the ConfigMap before it can create the container with that environment. When a required object or key is missing, look first at Pod events, not Java logs: Java has not started. By contrast, the value `"http://sandbox.carrier.example"` is a valid Kubernetes string, so the runtime can launch Java and the application can reject it. That failure belongs in the container logs.

The Java process receives its own environment at launch. It does not share that memory with the kubelet. Spring Boot adds the environment and the settings from `application.yml` to Spring’s `Environment`, which is the application’s view of its configuration sources. During controller construction, Spring resolves the `@Value` expressions and supplies the two strings to the constructor. Requests afterward read the final fields; there is no Kubernetes lookup for each request and no Java thread watching the ConfigMap.

### When You Write `configMap` Under `volumes`

A ConfigMap volume exposes the ConfigMap’s entries as files in a directory that containers in the Pod can mount. A `volumeMount` specifies where the directory appears inside a particular container. Here the `application.yml` key is a single string whose content is itself YAML.

Save this example as `quote-file-config.yaml`. This separate ConfigMap is intentionally mutable so you can observe file updates. It is not the versioned ConfigMap used by the Deployment above.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: quote-file-config
  namespace: shipping
data:
  application.yml: |
    quotes:
      carrier-base-url: "https://sandbox.carrier.example"
      config-revision: "file-v1"
```

Save the following as `quote-files-pod.yaml`. This Pod runs the same Java image with no carrier environment variables. `SPRING_CONFIG_ADDITIONAL_LOCATION` adds the explicit external file to Boot’s configuration locations. The values in that file override the corresponding values in the packaged `application.yml`. This is startup configuration, not a setting that enables live reload.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: quote-files
  namespace: shipping
spec:
  containers:
    - name: quotes
      image: registry.example.com/shipping/quote-service:1.0.0
      env:
        - name: SPRING_CONFIG_ADDITIONAL_LOCATION
          value: "file:/etc/quote-config/application.yml"
      volumeMounts:
        - name: quote-config
          mountPath: /etc/quote-config
          readOnly: true
  volumes:
    - name: quote-config
      configMap:
        name: quote-file-config
```

At Pod setup, the kubelet’s ConfigMap volume implementation builds a payload from `data` and `binaryData`. If `items` is nonempty, Kubernetes projects only the listed keys at their mapped paths. If `items` is omitted or empty, each key becomes a filename. It writes that payload under a kubelet-managed directory on the node before the runtime makes the directory visible in the container.

```mermaid
flowchart LR
    Values["Updated payload"] --> Files["New version directory"]
    Files --> Link["Data link switched"]
    Path["Visible application.yml"] --> Link
    Link --> Open["Next open reads new bytes"]
    Old["Open file handle"] --> Prior["Old file bytes"]
```
1. The kubelet takes the **Updated payload** and writes all its files into a **New version directory**. It can finish writing before readers see the new files.
2. Once the directory is ready, it performs **Data link switched**: it replaces the `..data` symbolic link so that it points to the new version directory.
3. **Visible application.yml** is a symbolic link that resolves through `..data`. A symbolic link is a filesystem entry that points to another path.
4. After **Data link switched**, **Next open reads new bytes** because a fresh open resolves the path through the new target directory.
5. An **Open file handle** still reads **Old file bytes** because it refers to the file opened before the link switched, not to the current meaning of the path.

The Kubernetes volume utility `AtomicWriter` implements the link switch. This avoids exposing partially written file contents during an update. It does not turn several application reads into a transaction: if you open one file before the switch and a second after it, you can read different revisions. Putting settings that must agree in one file gives a reload implementation one snapshot to read and validate.

For a mutable ConfigMap used as a normal volume, the kubelet reconciles the files as part of its work on the Pod. By default, the kubelet’s ConfigMap manager uses watches to track referenced mutable objects. Delivery still takes time: the node must learn the new value and reconcile the volume. Different nodes can switch at different times. Spring Boot reads its configuration file during startup and does not reload the controller when the projected file changes.

### See It Yourself

Apply the file-based example after substituting your image in the Pod manifest. Then wait for the Pod and forward to it directly:

```bash
kubectl apply -f quote-file-config.yaml
kubectl apply -f quote-files-pod.yaml
kubectl wait -n shipping --for=condition=Ready pod/quote-files --timeout=120s
kubectl port-forward -n shipping pod/quote-files 8081:8080
```

In a second terminal, first query `http://localhost:8081/quote-settings` and confirm that it reports `file-v1`. This Pod has no readiness probe, so `kubectl wait` can finish before the HTTP endpoint is available. Only after confirming `file-v1`, change `config-revision` in `quote-file-config.yaml` to `"file-v2"` inside the embedded YAML and apply it again. If the image includes `ls` and `cat`, use the following commands to compare the mounted files with the endpoint.

```bash
kubectl apply -f quote-file-config.yaml
kubectl exec -n shipping quote-files -- ls -la /etc/quote-config
kubectl exec -n shipping quote-files -- cat /etc/quote-config/application.yml
curl --fail --silent --show-error http://localhost:8081/quote-settings
```

Repeat the file check until it shows `file-v2`; `kubectl apply` does not wait for file projection. If the same JVM is still running, the endpoint continues to report `file-v1`. A restarted JVM can load `file-v2` at startup. If your image lacks the file-reading utilities, the HTTP check shows the active revision but does not verify the mounted bytes.

**Key points**
- The kubelet resolves ConfigMap references while preparing containers and volumes.
- Environment values are copied at container creation; a running process keeps its values.
- A normal ConfigMap volume updates by switching links, not by rewriting an open file.
- Spring Boot reading a file at startup does not make the file a live configuration source.

## Choose an Update Policy

Decide whether a setting may change while a request is in flight. A carrier URL generally should not change underneath a request that may retry against the same partner. For a setting like this, validate at startup and replace the Pod to apply a change. Choose live file reload only when the application has a reason to adopt changes without replacement and you can specify how to validate, publish, and roll back a new value.

```mermaid
flowchart TD
    Change["New value"] --> Policy{"When may it take effect?"}
    Policy -->|Next startup| Version["Versioned ConfigMap"]
    Policy -->|While running| Directory["Mounted directory"]
    Version -->|Update ConfigMap references in the Pod template| Replace["Replace Pods"]
    Directory --> Reload["Application validates and reloads"]
```
1. A **New value** starts with a decision, **When may it take effect?** The answer determines both delivery and update behavior.
2. **Next startup** selects a **Versioned ConfigMap**. Changing the Deployment’s reference changes its Pod template.
3. **Replace Pods** means new containers resolve the new name and validate the settings before becoming ready.
4. **While running** selects a **Mounted directory** so the kubelet can project updated files into an existing Pod.
5. **Application validates and reloads** is work the application must implement. Reading new bytes is not enough; the service must decide when they become active.

### Do Not Assume an Apply Is a Rollout

The wrong approach for environment variables is to edit a mutable ConfigMap and then wait for a Deployment rollout. The following illustrates the mistake for a Deployment referencing a mutable object named `quote-config-live`; it is not a command to run against the immutable `quote-config-v1` example.

```bash
kubectl patch configmap quote-config-live -n shipping --type=merge \
  -p '{"data":{"carrier-base-url":"https://api.carrier.example"}}'
kubectl rollout status deployment/quote-service -n shipping
# This observes a rollout; it does not start one.
```

Nothing in the Deployment template changed, so the Deployment controller has no reason to replace Pods. Yet a container created later can read the new value under the same name. A crash, scaling event, or node replacement can therefore leave old and new endpoints running at the same time without a deliberate rollout. A completed rollout status might be describing the previous Deployment revision.

The preferred correction is to create a new, immutable ConfigMap and update the template to name it. A `kubectl rollout restart deployment/quote-service -n shipping` can explicitly replace Pods if you must keep a mutable name. It does not version the ConfigMap payload, so restoring the old Pod template later does not restore the old data.

### Do Not Use `subPath` for a File You Expect to Update

A `subPath` selects one entry inside a volume and mounts that entry at the container path instead of mounting the volume directory. It is tempting when the container already has files in the destination directory. For projected ConfigMap content, a `subPath` mount does not receive updates.

The wrong mount for reload is the following fragment under a container:

```yaml
volumeMounts:
  - name: quote-config
    mountPath: /etc/quote-config/application.yml
    subPath: application.yml # Pins the file instead of following volume updates.
    readOnly: true
```

The right mount for reload exposes a dedicated directory. A reader can then reopen `/etc/quote-config/application.yml` and follow the current link. Mounting a directory hides image files at that directory while the mount is in place, so choose a path reserved for configuration.

```yaml
volumeMounts:
  - name: quote-config
    mountPath: /etc/quote-config # Reopen the file through this directory.
    readOnly: true
```

If you implement reload, read a fresh snapshot, validate it, and publish the complete value to request threads in one operation. Each request should capture one configuration snapshot and use it throughout. Keep the last valid value if a new file cannot be parsed. Report the rejection and the revision still in use, and include the rejected revision only if it can be identified. Do not log the file. A volume update can distribute a bad value to every node just as readily as a good one.

A rollout has its own cost. New Java processes compete for CPU while they start and may temporarily add load to downstream systems when traffic reaches them. Old and new revisions can serve concurrently during replacement. If the old and new carrier endpoints must never run together, an ordinary rolling update is not a sufficient cutover mechanism. Plan the traffic switch separately instead of assuming an immutable ConfigMap provides a fleet-wide transaction.

**Key points**
- Editing a ConfigMap does not change the Deployment’s Pod template.
- Use a new immutable name when startup configuration needs a reproducible rollout.
- A `subPath` mount does not follow ConfigMap volume updates.
- Live reload needs validation, one-step publication, and last-good behavior in the application.

## What ConfigMaps Are NOT

```mermaid
flowchart TD
    Input["Configuration need"] --> Kind{"What are you storing?"}
    Kind -->|Credential| Secret["Secret or credential store"]
    Kind -->|Small non-secret setting| Map["ConfigMap"]
    Kind -->|State that must survive Pod replacement| Store["Durable storage"]
```
1. Start with the **Configuration need**, then ask **What are you storing?** before choosing a Kubernetes object.
2. A **Credential** belongs in a **Secret or credential store**, with access managed for the applications that need it.
3. A **Small non-secret setting**, such as a carrier base URL, belongs in a **ConfigMap** when it should be supplied independently of the image.
4. **State that must survive Pod replacement**, such as customer data, belongs in **Durable storage** chosen for the application’s access and recovery needs.

### Not a Secret Store

Do not put a carrier API token in the same ConfigMap as the carrier URL. Anyone authorized to read that object can retrieve the token with the URL. The Java endpoint in this lesson also deliberately reports its configuration; adding credentials to its output would expose them regardless of where they came from. If a workload needs a credential, reference it separately through a Kubernetes Secret or your credential provider. Encoding a credential under `binaryData` does not protect it.

### Not a Writable Data Volume

A ConfigMap volume supplies read-only input to the application. It is not a place to persist the result of a quote, a cache checkpoint, or a customer’s shipping rules written at runtime. If the service copies a file into a writable location, edits to the copy do not update the ConfigMap. Choose storage based on which data must survive losing a Pod and which processes need to read or write it.

### Not a Configuration Coordinator

Kubernetes can report that a ConfigMap update was accepted. It cannot infer that every Java process has adopted it, that two services loaded complementary versions, or that the carrier accepted a request. A revision in an endpoint or startup log helps you observe what the application actually loaded. When correctness depends on several services changing together, define compatibility between revisions or use a deliberate cutover process.

**Key points**
- Keep credentials out of ConfigMaps and diagnostic endpoints.
- A ConfigMap volume is read-only input, not durable writable state.
- API state, mounted bytes, and active application settings are separate facts.

## Putting It All Together

Promote the same quote image and switch the carrier endpoint by adding a new configuration object. First make the new object available. Then update both references in the Deployment template in one change. Keep the old ConfigMap while a rollback to its template is still supported.

```mermaid
flowchart LR
    New["Create v2"] --> Ref["Reference v2"]
    Ref --> Pods["Replace Pods"]
    Pods --> Check["Verify v2"]
    Check -->|Accepted| Keep["Keep v1 for rollback"]
    Check -->|Rejected| Restore["Restore v1 references"]
```
1. **Create v2** stores the new endpoint and revision in a separate, immutable ConfigMap.
2. **Reference v2** changes both key references in the Deployment template, so the endpoint and reported revision originate from the same object.
3. **Replace Pods** is the Deployment controller’s response to the new template. Each new container takes its startup settings from `quote-config-v2`.
4. **Verify v2** means checking rollout status and confirming that a new Pod reports the expected endpoint and revision.
5. If the change is **Accepted**, **Keep v1 for rollback** so any replacement Pod built from the previous template can still start.
6. If the change is **Rejected**, **Restore v1 references** in the Deployment while preserving the same image.

Save `quote-config-v2.yaml` with the new endpoint. The name makes the configuration selection explicit; `config-revision` lets the application report that selection without access to the Kubernetes API.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: quote-config-v2
  namespace: shipping
immutable: true
data:
  carrier-base-url: "https://api.carrier.example"
  config-revision: "v2"
```

Change both `configMapKeyRef.name` values in `quote-deployment.yaml` from `quote-config-v1` to `quote-config-v2`. Leave the image unchanged. Apply the files in dependency order, then inspect the Pods.

```bash
kubectl apply -f quote-config-v2.yaml
kubectl apply -f quote-deployment.yaml
kubectl rollout status deployment/quote-service -n shipping --timeout=120s
kubectl get pods -n shipping -l app=quote-service
```

Stop the original port-forward if it is still running. Start a fresh port-forward to a new Pod and check `/quote-settings` for `v2` and `https://api.carrier.example`. Repeat for the other new Pod if you want to verify both replicas individually. If a Pod does not become ready, distinguish whether the container was prevented from starting or the Java process started and failed:

```bash
kubectl describe pod -n shipping <pod-name>
kubectl logs -n shipping <pod-name> -c quotes
```

Replace `<pod-name>` with the name returned by `kubectl get pods`. Use `kubectl describe` for events about unresolved references or container setup. Use `kubectl logs` for application startup errors such as a rejected URL. A syntactically valid but incorrect endpoint can still pass readiness, so check the actual reported value rather than relying on rollout status alone.

For rollback, change both references in the manifest back to `quote-config-v1`, apply it, and watch the rollout again. In this controlled example, `kubectl rollout undo deployment/quote-service -n shipping` can also restore the previous Pod template. If you use it, restore the manifest too; otherwise the next apply reintroduces `v2`. Neither rollback method can recover a ConfigMap you have deleted.

**Key points**
- Create the replacement ConfigMap before applying the template that references it.
- Change related key references together and verify the values loaded by new Pods.
- Keep the previous ConfigMap for as long as its Pod template is a rollback option.
- Treat a successful rollout and correct application configuration as separate checks.
