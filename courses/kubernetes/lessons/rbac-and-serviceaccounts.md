# RBAC and ServiceAccounts

At 09:10, a Java service named `invoice-reader` moved from a developer laptop to Kubernetes. It needed one setting: the banner text in the `invoice-settings` ConfigMap in the `billing` namespace. A ConfigMap stores non-secret configuration. A namespace is a named scope for Kubernetes objects such as ConfigMaps and Pods.

The developer’s laptop could read the ConfigMap, but the same request from the running service got `403 Forbidden`. The laptop and the service were not making the request as the same identity. The service ran in a Pod, Kubernetes’ unit for running one or more containers, and the API server evaluated the Pod’s credentials.

The team could have fixed the symptom by giving the service broad access. That would have turned a one-setting reader into a workload that could inspect unrelated configuration. Instead, they gave it a dedicated ServiceAccount, a Kubernetes identity for a workload, and granted that identity one operation: get `billing/invoice-settings` by name.

The next deployment read the banner successfully. A request for a different ConfigMap still returned `403`. The team recorded both checks: the intended read succeeded, and the specific out-of-scope read was denied.

**Role-based access control (RBAC) is Kubernetes’ way of granting an authenticated identity specific operations on API resources through rules and bindings.**

## Start With the Request

Write down the request before writing the role. `invoice-reader` sends `GET /api/v1/namespaces/billing/configmaps/invoice-settings` to the Kubernetes API server, the control-plane process that accepts Kubernetes API requests. For authorization, that URL becomes an operation named `get` on the `configmaps` resource in the core API group, in namespace `billing`, with resource name `invoice-settings`. An API group is a family of resources; RBAC represents the core group as the empty string, `""`.

A `Role` holds permission rules in one namespace. A `RoleBinding` names the identities that receive those rules; each identity listed in the binding is called a *subject*. A Pod selects its ServiceAccount with `spec.serviceAccountName`. Think of that field as choosing who makes the request, not what that identity is allowed to do.

```mermaid
flowchart LR
    POD["Invoice Pod"] --> SA["Invoice ServiceAccount"]
    SA --> BIND["Billing RoleBinding"]
    BIND --> ROLE["Settings Role"]
    ROLE --> RULE["Get invoice-settings"]
```

1. **Invoice Pod** selects the identity it will use through `spec.serviceAccountName`.
2. **Invoice ServiceAccount** is the `invoice-reader` identity in `billing`. The arrow to **Billing RoleBinding** means the binding names that identity as a subject; the ServiceAccount does not contain a list of bindings.
3. **Billing RoleBinding** references **Settings Role** in `billing`, the same namespace as the binding.
4. **Settings Role** grants **Get invoice-settings**: the `get` verb on the named ConfigMap in `billing`. It does not grant collection operations or access to other ConfigMaps.

A `ClusterRole` also holds rules, but its definition is not tied to one namespace. A `RoleBinding` can reference a `ClusterRole` to reuse a set of rules while granting its namespaced permissions only in the binding’s namespace. A `ClusterRoleBinding` grants a `ClusterRole` without that namespace boundary. Use the first pattern to share a rule definition across teams without giving each team access to every namespace.

The verb matters as much as the resource. `get` reads a single named object; `list` returns a collection; `watch` streams changes. A client-side cache that first lists objects and then watches for changes does not just perform a more efficient `get`. It makes different requests that need different permissions. Before adopting such a client, check whether you need that access or just one named read.

You might not need an API request at all. If the Java process only needs to read configuration, a ConfigMap mounted as files can be a better fit. The kubelet, the agent running on the node, supplies the volume; the application does not need its own Kubernetes API credential for that read. The example uses a direct API call so you can see the identity and permission boundary end to end.

**Key points**
- A ServiceAccount identifies a workload; a binding grants that identity permissions.
- Match the rule to the verb, API group, resource, namespace, and name the client actually uses.
- A `RoleBinding` referencing a `ClusterRole` still grants namespaced access only in the binding’s namespace.

## Wire One Java Reader

Save the following as `invoice-access.yml`. The ServiceAccount disables automatic token mounting so Pods that merely select it do not automatically receive a token. The application Pod explicitly requests a token in a *projected volume*, a volume whose files Kubernetes assembles from declared sources. This design makes the credential visible in the Pod specification and mounts it only in the container that needs it.

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: billing
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: invoice-settings
  namespace: billing
data:
  banner: "Invoices close at 17:00."
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: invoice-reader
  namespace: billing
automountServiceAccountToken: false
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: invoice-settings-reader
  namespace: billing
rules:
  - apiGroups: [""]
    resources: ["configmaps"]
    resourceNames: ["invoice-settings"] # Limit the rule to one object.
    verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: invoice-settings-reader
  namespace: billing
subjects:
  - kind: ServiceAccount
    name: invoice-reader
    namespace: billing
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: invoice-settings-reader
```

Here is the application. `InvoiceSettingsReader` uses Java’s `HttpClient` and constructor injection: its credentials path, HTTPS client, and API origin are supplied when it is created. The call reads the token file each time so it can pick up a replacement after rotation. For the demo, it prints the raw ConfigMap JSON; a production reader can extract the field it needs instead of logging the whole object.

```java
package com.example.billing;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.time.Duration;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;

public final class InvoiceSettingsReader {
    private static final String SETTINGS_PATH =
            "/api/v1/namespaces/billing/configmaps/invoice-settings";
    private final HttpClient client;
    private final URI apiOrigin;
    private final Path tokenFile;

    public InvoiceSettingsReader(HttpClient client, URI apiOrigin, Path tokenFile) {
        this.client = client;
        this.apiOrigin = apiOrigin;
        this.tokenFile = tokenFile;
    }

    public String readSettings() throws IOException, InterruptedException {
        String token = Files.readString(tokenFile).strip(); // Use the current token.
        HttpRequest request = HttpRequest.newBuilder(apiOrigin.resolve(SETTINGS_PATH))
                .timeout(Duration.ofSeconds(5))
                .header("Authorization", "Bearer " + token)
                .header("Accept", "application/json")
                .GET()
                .build();
        HttpResponse<String> response =
                client.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() != 200) {
            throw new IOException("Kubernetes API returned HTTP " + response.statusCode());
        }
        return response.body();
    }

    public static void main(String[] args) throws Exception {
        Path credentials = Path.of("/var/run/invoice-api");
        SSLContext tls = clusterTls(credentials.resolve("ca.crt"));
        try (HttpClient client = HttpClient.newBuilder()
                .sslContext(tls)
                .connectTimeout(Duration.ofSeconds(2))
                .build()) {
            InvoiceSettingsReader reader = new InvoiceSettingsReader(
                    client, URI.create("https://kubernetes.default.svc"),
                    credentials.resolve("token"));
            System.out.println(reader.readSettings());
        }
    }

    private static SSLContext clusterTls(Path caFile) throws Exception {
        KeyStore trustStore = KeyStore.getInstance(KeyStore.getDefaultType());
        trustStore.load(null, null);
        CertificateFactory certificates = CertificateFactory.getInstance("X.509");
        try (var input = Files.newInputStream(caFile)) {
            int index = 0;
            for (Certificate certificate : certificates.generateCertificates(input)) {
                trustStore.setCertificateEntry("cluster-ca-" + index++, certificate);
            }
        }
        TrustManagerFactory trustManagers =
                TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        trustManagers.init(trustStore);
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null, trustManagers.getTrustManagers(), null);
        return tls;
    }
}
```

The `javax.net.ssl` imports are Java SE TLS APIs, not legacy Java EE APIs. TLS validates the API server’s certificate; the bearer token identifies the client to that server. A bearer token is a credential the holder can present as-is, so validating the server before sending it is part of keeping it private. Leave certificate and host-name checks enabled. The example assumes the cluster serves the API under `kubernetes.default.svc` with a certificate valid for that name; use your platform’s supported in-cluster HTTPS endpoint if it differs.

Package the source as `src/com/example/billing/InvoiceSettingsReader.java` and put this `Dockerfile` at the project root. The build uses only the JDK; there are no framework dependencies.

```dockerfile
FROM eclipse-temurin:25-jdk AS build
WORKDIR /build
COPY src/ src/
RUN javac --release 25 -d /classes src/com/example/billing/InvoiceSettingsReader.java

FROM eclipse-temurin:25-jre
COPY --from=build /classes /app/classes
USER 10001:10001
ENTRYPOINT ["java", "-cp", "/app/classes", "com.example.billing.InvoiceSettingsReader"]
```

Save the Pod as `invoice-pod.yml`. The kubelet projects the token and the cluster CA bundle, which contains certificates the application trusts when verifying the API server. The `kube-root-ca.crt` ConfigMap is normally published into each namespace by the control plane. The application’s permission to read `invoice-settings` does not need to include reading that CA ConfigMap through the API.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: invoice-reader
  namespace: billing
spec:
  serviceAccountName: invoice-reader
  automountServiceAccountToken: false
  restartPolicy: Never
  containers:
    - name: java
      image: registry.example.com/billing/invoice-reader:1.0.0
      volumeMounts:
        - name: invoice-api
          mountPath: /var/run/invoice-api
          readOnly: true
  volumes:
    - name: invoice-api
      projected:
        sources:
          - serviceAccountToken:
              path: token
              expirationSeconds: 3600
          - configMap:
              name: kube-root-ca.crt
              items:
                - key: ca.crt
                  path: ca.crt
```

```mermaid
flowchart LR
    NODE["Kubelet"] --> VOL["Projected volume"]
    VOL --> JAVA["Java reader"]
    JAVA --> API["Kubernetes API server"]
    API --> JAVA
```

1. **Kubelet** prepares **Projected volume** before starting the container, supplying the token and CA bundle declared in the Pod.
2. **Projected volume** makes those files available to **Java reader** at `/var/run/invoice-api`. It does not grant **Java reader** permission to modify the files or read arbitrary ConfigMaps.
3. **Java reader** trusts the mounted CA for its HTTPS client, reads the current token, and sends a named `GET` to **Kubernetes API server**.
4. **Kubernetes API server** returns the ConfigMap to **Java reader** if the request is authenticated, authorized, and the object exists. The demo prints the document and exits.

Use a registry you can push to and that the cluster can pull from. Replace the image in `invoice-pod.yml` to match the tag you build. The identity applying the files is your deployer identity, not the application’s ServiceAccount.

```bash
IMAGE=registry.example.com/billing/invoice-reader:1.0.0 # Replace with your registry.
docker build -t "$IMAGE" .
docker push "$IMAGE"
kubectl apply -f invoice-access.yml
kubectl apply -f invoice-pod.yml
kubectl -n billing wait --for=jsonpath='{.status.phase}'=Succeeded pod/invoice-reader --timeout=120s
kubectl -n billing logs pod/invoice-reader
```

**Key points**
- Make API credential delivery explicit and mount the credential only where it is needed.
- Reuse the HTTP client but reread the token file for each call.
- Verify the API server’s certificate before presenting a bearer token.

## Under the Hood

There are two separate HTTP exchanges: one to issue credentials for the Pod, and one to use those credentials. Creating the ServiceAccount does not itself create a long-lived token Secret. Creating the Role does not preload permissions into the JVM. The persistent configuration lives in Kubernetes objects, and each application request carries a credential that the API server evaluates at request time.

```mermaid
sequenceDiagram
    participant K as Kubelet
    participant A as API server
    participant V as Volume
    participant J as Java client
    participant R as RBAC
    K->>A: Request bound token
    A-->>K: Return signed token
    K->>V: Publish token and CA
    J->>V: Read token and CA
    J->>A: Send HTTPS GET with token
    A->>R: Check identity and operation
    R-->>A: Return allow or no opinion
    A-->>J: Return response
```

1. **Kubelet** sends **API server** a `TokenRequest` for the Pod’s ServiceAccount, bound to that Pod. The kubelet uses its own authenticated connection for this exchange; it does not use the application token it is asking for.
2. **API server** returns a signed token to **Kubelet**. The token identifies the ServiceAccount and carries an expiration, an intended recipient called its *audience*, and the Pod binding. It does not carry the Role’s permissions.
3. **Kubelet** publishes the token and CA bundle into **Volume**. While the Pod runs, **Kubelet** refreshes the projected token before expiration.
4. **Java client** loads the CA from **Volume** when constructing its TLS context. It reads the token path again before each API call. That difference matters: a token can rotate during the lifetime of the HTTP client.
5. **Java client** sends **API server** an HTTPS `GET` with the token in the `Authorization` header. **API server** authenticates the token and derives the caller’s identity from it, not from the namespace in the URL.
6. **API server** asks **RBAC** whether that identity and its groups can perform the operation described by the request attributes.
7. **RBAC** returns an allow for a matching rule or no opinion if no rule matches. If other authorizers are configured, the configured authorization chain determines the overall result.
8. **API server** returns a response to **Java client**. If authentication and authorization succeed, the API server can look up the named object. An authorization denial returns `403 Forbidden`; an authorization evaluation error can return `500 Internal Server Error`.

### From Token Request to File

At Pod creation, the ServiceAccount admission controller checks the Pod’s ServiceAccount assignment. If the Pod does not name an account, Kubernetes assigns the namespace’s `default` ServiceAccount. Admission is the stage that checks or changes eligible API writes before they are stored. Here the Pod names `invoice-reader`, automatic token mounting is disabled, and the manifest declares its own projected volume.

On the selected node, the kubelet works from the Pod specification to prepare that volume. It requests the token through `POST /api/v1/namespaces/billing/serviceaccounts/invoice-reader/token`. This is the `token` *subresource*: an operation exposed underneath a named ServiceAccount. The kubelet’s request identifies the specific Pod to bind the token to. The API server signs and returns a JSON Web Token, a compact signed credential with claims including issuer, audience, and expiration.

The audience defaults to the Kubernetes API server for the volume shown here. If you also need to authenticate to another service, request a separate token with that service’s audience and project it to a different path. An audience names the intended recipient; it is not an RBAC rule and does not grant access to anything on its own.

The kubelet replaces the projected token file as part of volume updates. Opening the path on each call gets the replacement; keeping the original contents in a Java field does not. Do not mount an individual projected file through `subPath` if you need updates: that mount does not receive changes from the projected volume.

### From HTTP Request to Permission

The Java demo has one caller thread invoking `HttpClient.send`, which blocks that thread while the HTTP client handles network I/O. The kubelet refreshes credentials separately on the node. A longer-running Java service can share a client across requests, but each caller still goes through network I/O and a control-plane request when it calls the Kubernetes API.

The API server’s authentication layer validates the presented ServiceAccount token, including its signature, audience, expiration, and applicable bound object references. For this account, it establishes the username `system:serviceaccount:billing:invoice-reader` and groups that include `system:serviceaccounts`, `system:serviceaccounts:billing`, and `system:authenticated`. A group is a set of identities that a binding can target together.

The request path supplies authorization attributes such as API group `""`, resource `configmaps`, namespace `billing`, name `invoice-settings`, and verb `get`. The RBAC authorizer resolves rules from ClusterRoleBindings and from RoleBindings in the requested namespace whose subjects match the user or one of its groups. The API server maintains informer-backed caches of RBAC objects: informers keep local views updated from API changes, so authorization does not require issuing fresh storage queries for every role and binding on every request.

Matching checks the verb, group, resource or subresource, and any resource-name restriction. A matching rule is enough for RBAC to allow the request. Rules add permissions; they do not subtract them. That is why a narrow Role cannot cancel a broad grant that the same account inherited through a group. Once authorizers allow the read, the API server can retrieve the object through its resource storage path. Admission does not run on this ordinary `GET`.

### See It Yourself

Use the following commands as an operator authorized to impersonate this ServiceAccount. `kubectl auth can-i` submits an access review; it asks whether an operation would be allowed without reading the target object. `--as` checks the authorization decision for an impersonated identity. It does not use the Pod’s projected token and cannot prove token issuance, rotation, or TLS works.

```bash
ACCOUNT=system:serviceaccount:billing:invoice-reader

kubectl auth can-i get configmaps/invoice-settings -n billing --as="$ACCOUNT"
kubectl auth can-i get configmaps/other-settings -n billing --as="$ACCOUNT"
kubectl auth can-i list configmaps -n billing --as="$ACCOUNT"
kubectl -n billing logs pod/invoice-reader
```

In a cluster with only the relevant grants shown here, expect `yes`, `no`, and `no` for the three reviews. For `--as="$ACCOUNT"` alone, the API server supplies `system:serviceaccounts`, `system:serviceaccounts:billing`, and `system:authenticated`. If you pass any `--as-group` flags, the two ServiceAccount-specific groups are no longer filled in automatically. Include them explicitly if needed; explicit group impersonation requires its own permissions. The Pod log tests the actual call rather than the simulated identity. If API audit logging is enabled, inspect the event for the ServiceAccount username, resource, verb, namespace, and response status. A metadata-level audit policy records the request metadata without needing the ConfigMap response body.

**Key points**
- The kubelet requests and rotates Pod-bound tokens; possession of a token does not establish API permissions.
- The API server derives identity from authentication and operation details from the request.
- Access reviews test permissions; an actual Pod request also tests credential delivery, TLS, and object lookup.

## Keep the Boundary Under Load

The wrong fix for the original `403` is to turn a named rule into an unrestricted one. The first manifest below is a counterexample, not a grant to apply. If bound, it permits every verb on resources in every API group within the applicable scope of the binding. The second is the named grant from the example.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: invoice-reader-too-broad
  namespace: billing
rules:
  - apiGroups: ["*"]
    resources: ["*"] # Wrong: unrelated resources become reachable.
    verbs: ["*"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: invoice-settings-reader
  namespace: billing
rules:
  - apiGroups: [""]
    resources: ["configmaps"]
    resourceNames: ["invoice-settings"] # Right: name the object being read.
    verbs: ["get"]
```

Resist adding `list` and `watch` because a library reports `403` while starting a cache. With a `resourceNames` restriction, a list or watch request must include a `metadata.name` field selector matching an allowed name. An unrestricted list cannot match that rule. If the client cannot use a named read or an appropriately filtered collection request, decide whether broader access is warranted rather than removing the restriction reflexively. `resourceNames` cannot constrain top-level `create` or `deletecollection` by object name. A `create` request on a named subresource, such as `serviceaccounts/token`, can match the parent resource’s name.

Check indirect access as well as direct reads. A workload that can create Pods in a namespace can potentially cause the kubelet to mount Secrets into those Pods or run them as another ServiceAccount in that namespace, subject to the cluster’s admission controls. A grant to create Pods deserves a different review than a grant to read a ConfigMap. Keep sensitive workloads and their ServiceAccounts out of namespaces where untrusted principals can create or modify workloads without suitable restrictions.

```mermaid
flowchart TD
    FAIL["Failed API read"] --> AUTH["401 authentication"]
    FAIL --> DENY["403 authorization"]
    FAIL --> MISSING["404 object lookup"]
    FAIL --> PRESSURE["429 or timeout"]
    AUTH --> TOKEN["Check token and audience"]
    DENY --> RULE["Check exact access"]
    MISSING --> NAME["Check name and namespace"]
    PRESSURE --> LOAD["Check load and latency"]
```

1. **Failed API read** splits into different diagnoses. Start with the actual HTTP status or client exception; do not start by editing a Role.
2. **401 authentication** leads to **Check token and audience**. Check whether the client sent the credential, the token rotated, and the request went to its intended API server. An untrusted TLS certificate produces a client-side failure before you receive an HTTP status.
3. **403 authorization** leads to **Check exact access** for this `GET`. Compare the effective identity and groups, verb, resource, API group, namespace, and name against the bindings.
4. **404 object lookup** leads to **Check name and namespace**. An allowed named read can still refer to an object that was never created or has been deleted.
5. **429 or timeout** leads to **Check load and latency**. A `429` is a rejection due to request pressure or limits; a timeout can also come from the network or a slow API server. Neither is evidence that adding permissions will help.

Under load, the API server is shared infrastructure. If 100 replicas each read settings before handling every customer request, they create control-plane traffic that grows with customer traffic. Instead, refresh the setting at a bounded interval and share the last successful value across threads inside each replica. Add jitter, a small random variation in refresh timing, so replicas do not all poll together after a rollout. Decide how stale the setting may become: a banner can tolerate an old value longer than a setting that controls whether new invoices may be accepted.

Limit retries to failures where another attempt could help, such as transient network errors or `429` responses. Use backoff, an increasing wait between attempts, within a total time budget. Do not keep retrying `401` or `403` on every user request. Emit a diagnostic without the token and alert on persistent failures. If you need to drop a grant during an incident, remove or narrow the effective binding and check the result rather than waiting for token expiration. Token validity and authorization are separate, and cached policy updates may take a short time to propagate.

**Key points**
- Fix missing permissions by matching the request, not by adding wildcards.
- Review what workload creation enables indirectly, not just which objects can be read directly.
- Keep customer request volume from becoming Kubernetes API request volume.

## What RBAC and ServiceAccounts Is NOT

```mermaid
flowchart LR
    Q["Which boundary"] --> ID["Prove identity"]
    Q --> API["Allow API operation"]
    Q --> NET["Restrict traffic"]
    Q --> RUN["Constrain Pod execution"]
```

1. **Which boundary** asks what failure you are trying to prevent. A deployment may need every control shown here, but one control does not replace the others.
2. **Prove identity** is authentication: establish which ServiceAccount, user, or other identity made the request.
3. **Allow API operation** is authorization: RBAC can grant that identity permission to perform a Kubernetes API operation.
4. **Restrict traffic** is a network concern: a NetworkPolicy, when enforced by the cluster’s networking implementation, can restrict selected Pod connections. It does not grant a ConfigMap read.
5. **Constrain Pod execution** is an admission and runtime concern: Pod Security Admission can reject Pods that violate the namespace’s configured security standard. It does not turn a ServiceAccount into a read-only identity.

### Not a Token Factory You Need to Manage

A ServiceAccount names an identity. Use a projected token for a Pod that needs to act as that identity. Do not create a permanent token Secret just to avoid handling rotation, and do not copy the Pod’s token to a developer laptop. Inspect the Pod spec and check from the Pod when you need to validate credential delivery. If the Pod does not call the Kubernetes API at all, disable automatic mounting and omit the explicit projection.

### Not a Deny List

A grant allowing `get` on `invoice-settings` cannot block access that another binding grants. For example, a binding that grants all ConfigMap reads in `billing` to `system:serviceaccounts:billing` also applies to `invoice-reader`, even if its dedicated Role names only one object. Fix the broad grant at its source. Adding another Role with fewer verbs does nothing to the permissions the identity already has.

### Not a Container or Network Sandbox

A ServiceAccount does not restrict Linux system calls, control an outbound database connection, or determine what the container can read from its filesystem. It also does not become a cloud identity simply because it exists; a cloud workload identity integration needs its own trust configuration. For this workload, scope Kubernetes API permission with RBAC, mount only the credential it needs, and use separate controls for network access and Pod execution.

**Key points**
- Token projection, API authorization, and runtime isolation address different risks.
- Audit grants to both the identity and its groups; RBAC permissions are additive.
- A Pod that never calls the Kubernetes API does not need a Kubernetes API token.

## Putting It All Together

Treat permissions as part of the application’s API contract. In review, list the exact requests the Java process sends, then show how each maps to one grant. Pair each allowed operation with a nearby denied operation so reviewers can tell whether a successful deployment proves the intended boundary or just proves the identity has access to something.

```mermaid
flowchart LR
    REQ["Write named request"] --> GRANT["Grant exact rule"]
    GRANT --> TEST["Test allow and deny"]
    TEST --> RUN["Run real Pod"]
    RUN --> OBS["Watch API failures"]
    OBS --> REQ
```

1. **Write named request** records the method and path the application actually uses: `GET` on `billing/invoice-settings`.
2. **Grant exact rule** gives the dedicated ServiceAccount that operation via a RoleBinding and gives the Java container a projected credential.
3. **Test allow and deny** checks that the intended `get` passes and that a different name, collection read, and write do not.
4. **Run real Pod** checks the real credential, CA, network route, and object lookup together. An access review alone cannot replace this step.
5. **Watch API failures** separates authorization regressions from credential and load problems. Feed any new API requirement back into **Write named request** before changing the grant.

When the settings move to a namespace named `shared-config`, change the request path and create the Role and RoleBinding in `shared-config`. In the binding’s subject, keep `namespace: billing`; that is where `invoice-reader` exists. There is no need for a ClusterRoleBinding just because the caller and resource live in different namespaces. Verify the change in the target namespace and check that it did not grant collection access.

```bash
ACCOUNT=system:serviceaccount:billing:invoice-reader

kubectl auth can-i get configmaps/invoice-settings -n shared-config --as="$ACCOUNT"
kubectl auth can-i list configmaps -n shared-config --as="$ACCOUNT"
kubectl auth can-i update configmaps/invoice-settings -n shared-config --as="$ACCOUNT"
```

Once the new read is working, remove the old binding if the application no longer needs it. Recheck the old namespace afterward. The end state is not simply “the banner renders.” It is “the banner renders using a rotating credential, and the workload cannot read or change objects outside the contract we reviewed.”

**Key points**
- Review permission changes alongside the code that changes API requests.
- Bind a cross-namespace grant where the resource lives; identify the subject where the ServiceAccount lives.
- Make expected denials part of release verification, not just incident diagnosis.
