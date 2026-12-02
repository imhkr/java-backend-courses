# Secrets

The `invoice-api` team moves a Spring Boot service from a laptop to Kubernetes. On the laptop, PostgreSQL accepts a password from a local settings file. In the cluster, the team needs to give three copies of the service that same setting without putting it into the application image or committing it to Git.

The team first pastes the password into a Deployment manifest, the file that describes how to run those copies. The service starts, but now anyone who can read the manifest can read the password. Moving it into a separate YAML file and converting it to base64 changes what it looks like, not who can recover it. Base64 is an encoding, not encryption.

Instead, the team stores the credential in a Kubernetes object named `invoice-db`. The Deployment names the object but carries none of its values. Each Pod, the unit Kubernetes schedules onto a machine, gets a directory containing two files. Spring Boot reads those files as database settings during startup.

A month later, the team changes the password and learns the other half of the design: updating the Kubernetes object does not rebuild a running Java application's connection pool. The team needs a deliberate handoff between the old and new credentials, not just a successful `kubectl` command.

**A Kubernetes Secret is a namespaced API object that stores sensitive byte values under named keys so authorized workloads can consume them without embedding the values in their images or workload manifests.**

## Separate Values From Workload Configuration

A namespace is a named scope for Kubernetes objects. The `invoice-db` Secret and the Pods that reference it both live in the `invoicing` namespace. A volume reference names the Secret within that namespace; it does not reach into another one. A different namespace can have its own `invoice-db` without either object replacing the other.

The Secret in this lesson has type `Opaque`, the general-purpose type for application credentials. Its `data` field maps keys to byte values. In JSON or YAML those bytes appear as base64 text so they can travel in a text document. Kubernetes also accepts a write-only `stringData` field for supplying ordinary text; the API server merges it into `data` when processing the write. Neither field makes a checked-in manifest safe. If you can read the manifest, you can recover its values.

```mermaid
flowchart LR
    O["Operator"]
    S["invoice-db Secret"]
    D["invoice-api Deployment"]
    P["invoice-api Pod"]
    J["Spring Boot"]
    O -->|"creates values"| S
    D -->|"defines volume reference"| P
    S -->|"supplies two files"| P
    P -->|"exposes mounted directory"| J
```

1. **Operator** creates the **invoice-db Secret** with two values: the database username and password. The values live separately from the application's desired runtime configuration.
2. The **invoice-api Deployment** defines a volume reference in its template for each **invoice-api Pod**. The reference contains the Secret's name and the keys to mount, not the credential bytes.
3. The **invoice-db Secret** supplies the two files through Kubernetes' volume handling on the machine running the **invoice-api Pod**. The Secret itself does not run a process or push a message.
4. The **invoice-api Pod** exposes the mounted directory to **Spring Boot**, which reads the files as configuration. The application does not need to call the Kubernetes API.

There are two common ways to deliver Secret values to a container. An environment variable is a name-value pair passed to a process when it starts. A Secret-backed volume is a mounted directory in which Kubernetes makes selected keys available as files. Environment variables are reasonable for software that only accepts that interface and that you already plan to restart on each change. Files work well here because Boot can read the directory directly, and only the container that needs the credential needs the mount.

A Secret is a delivery mechanism, not a complete security policy. The credential still exists in the API server's backing store, on the machine running the Pod, and in the application after Boot reads it. Splitting the value from the Deployment makes it easier to restrict access and change the credential independently. It does not remove the need to protect each place the value reaches.

**Key points**
- Secret references resolve within the Pod's namespace.
- `data` uses base64 encoding; `stringData` accepts plaintext on writes.
- A separate Secret keeps credential bytes out of the Deployment, not out of the system.

## Mount a Database Credential

Assume the `invoicing` namespace already exists, the `invoice-api` image contains a Spring Boot application with JDBC support and the PostgreSQL driver, and a PostgreSQL server is reachable at `postgres.invoicing.svc.cluster.local`. The database role and password must already exist in PostgreSQL. Creating a Kubernetes Secret does not create or change a database role.

For this example, start with two files supplied through your team's credential-handling process. Each contains just the value, without a trailing newline. `--from-file` reads the file bytes, including any newline; don't rely on a consumer to trim them. Keep the input directory outside the checkout and restrict who can read it.

```bash
secret_dir="${HOME}/.local/share/invoice-db-input"
kubectl -n invoicing create secret generic invoice-db \
  --from-file="spring.datasource.username=${secret_dir}/username" \
  --from-file="spring.datasource.password=${secret_dir}/password"
```

This command creates the object without putting the credential values in the command-line arguments or printing a manifest containing them. It does not secure the input files for you. Remove those files when your credential-handling process no longer needs them. The command is a create operation, so it fails if the object already exists.

The Deployment manifest below mounts only the two named keys. Replace the example image with your published image before applying the file. The manifest assumes a Linux container and an image that can run as numeric user and group `10001`.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: invoice-api
  namespace: invoicing
spec:
  replicas: 3
  selector:
    matchLabels:
      app: invoice-api
  template:
    metadata:
      labels:
        app: invoice-api
    spec:
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
      containers:
        - name: invoice-api
          image: registry.example.com/invoice-api:1.4.0
          volumeMounts:
            - name: db-credentials
              mountPath: /run/secrets/invoice-db
              readOnly: true
      volumes:
        - name: db-credentials
          secret:
            secretName: invoice-db
            defaultMode: 0440
            items:
              - key: spring.datasource.username
                path: spring.datasource.username
              - key: spring.datasource.password
                path: spring.datasource.password
```

The `items` list is a contract: Kubernetes exposes those keys under those file names. If either key is missing, Kubernetes cannot prepare this required mount, and the application container does not start. The `0440` mode requests owner and group read permission without access for other users. The Pod's `fsGroup` gives the application group access to the mounted files. The read-only mount prevents the application from editing them; it does not prevent a process with read access from copying them.

A service account is the identity a Pod can use to authenticate to the Kubernetes API. This application has no reason to do that, so the manifest disables automatic mounting of the service account token. The Secret mount still works: the node agent fetches the Secret using its own identity, not the application's.

Spring Boot calls the file-per-property layout a *configuration tree*. Put this in the application's `application.yml`:

```yaml
spring:
  config:
    import: "configtree:/run/secrets/invoice-db/"
  datasource:
    url: "jdbc:postgresql://postgres.invoicing.svc.cluster.local:5432/invoices"
```

Boot treats each file name as a property name and reads its contents as the value. `spring.datasource.username` and `spring.datasource.password` are the names Boot uses to configure the `DataSource`, the Java interface for obtaining database connections. The import is not marked `optional:`: if the directory is missing when you run the app, Boot should stop rather than proceed with a different configuration by accident. For a laptop run, explicitly supply a local configuration that does not require this cluster-specific mount.

```mermaid
flowchart LR
    K["Secret keys"]
    F["Mounted files"]
    C["Boot property source"]
    D["DataSource"]
    P["PostgreSQL"]
    K -->|"items selects keys"| F
    F -->|"configtree reads files"| C
    C -->|"Boot binds settings"| D
    D -->|"opens connections"| P
```

1. **Secret keys** identify the username and password. The Deployment's `items` list selects them and defines the names of the **Mounted files**.
2. **Mounted files** become entries in a **Boot property source**, a collection of values Boot can resolve by property name. The `configtree:` import tells Boot where to read them.
3. The **Boot property source** supplies the two credential properties. Together with the JDBC URL, Boot uses them to configure the **DataSource**.
4. The **DataSource** opens connections to **PostgreSQL** as needed. PostgreSQL decides whether the supplied username and password can authenticate. A successful mount says nothing about that decision.

Save the Deployment as `invoice-api.yaml`, then apply it and watch the rollout. A rollout is the process of bringing Pods up to the Deployment's desired template.

```bash
kubectl apply -f invoice-api.yaml
kubectl -n invoicing rollout status deployment/invoice-api --timeout=120s
```

This manifest has no database-aware readiness check. A successful rollout shows that Kubernetes considers the new Pods available, not that a query succeeded. A connection pool may open its first connection only when the application needs one. Test a real database-backed operation before treating the deployment as healthy.

**Key points**
- Use `--from-file` to create the Secret without putting values in arguments or manifests.
- Mount only the keys the container needs, and match the file permissions to its runtime identity.
- `configtree:` feeds Boot properties without giving the application Kubernetes API credentials.
- A successful rollout does not establish that database authentication works.

## Under the Hood

A Secret mount crosses three boundaries: from the operator to the control plane, from the control plane to the node, and from the node's filesystem to the JVM. The control plane is the set of components that stores and reconciles the desired cluster state. A node is the machine where a Pod runs. The component that prepares and supervises Pods on that node is the **kubelet**.

```mermaid
sequenceDiagram
    participant O as kubectl
    participant A as API
    participant K as Kubelet
    participant N as Node FS
    participant B as Boot
    O->>A: Create invoice-db
    O->>A: Apply Deployment
    A-->>K: Assigned Pod observed
    K->>A: Load referenced Secret
    A-->>K: Secret data
    K->>N: Publish credential files
    K->>B: Start JVM with mount
    B->>N: Read config tree
    N-->>B: Return file values
```

1. **kubectl** creates `invoice-db`. The **API** authenticates and authorizes the caller, validates the object, and persists the accepted Secret.
2. **kubectl** applies the Deployment through the **API**. The Deployment does not contain the credential data.
3. The **API** exposes the resulting Pod after controllers create it and the scheduler assigns it to a node. The **Kubelet** observes that assignment; the arrow does not mean the API server starts a process on the node.
4. The **Kubelet** loads the referenced Secret through its Secret manager. That manager can serve from a local cache, so the diagram shows a logical dependency on the **API**, not a request on every volume check.
5. The **API** supplies the Secret data to the authorized **Kubelet**, which now has the key-to-byte mapping for the mount.
6. The **Kubelet** publishes the credential files on the **Node FS**, the node filesystem, before allowing the container to start.
7. The **Kubelet** asks the container runtime to start the container with the prepared mount. The container starts the JVM, and **Boot** begins application startup.
8. **Boot** resolves the `configtree:` import and opens the named files through the mounted **Node FS** directory.
9. The **Node FS** returns the bytes to **Boot**. Boot can resolve those values as properties and use them to configure the application's database connection pool.

### What Happens at Startup

On the first write, `kubectl` reads the local files and submits an API object, not a filesystem mount. The Kubernetes API represents Secret data as a map from key names to byte values. The API server stores the object in its backing database, normally `etcd`. If the cluster configures encryption at rest for Secrets, the API server encrypts that resource's stored representation before writing it. An authorized API read still returns the values. Encryption at rest protects storage access; it is not an extra permission check on reads through the API.

The Deployment and ReplicaSet controllers work asynchronously: the first reconciles the Deployment to a ReplicaSet, which in turn creates the Pods. The scheduler assigns each Pod to a node. It is not the scheduler's job to validate the PostgreSQL credential or even to prepare the mount. The kubelet discovers the Secret reference when preparing the Pod. On a cluster using the Node authorizer, its node identity is authorized to read Secrets needed by Pods assigned to that node. The Pod's service account does not need permission to `get` Secrets for the mount to work.

On Linux, Kubernetes backs Secret volumes with `tmpfs`, a memory-backed filesystem. The kubelet maps the selected keys to file paths and uses Kubernetes' `AtomicWriter` to publish a new directory of files. The visible file names point through a symlink named `..data`; a symlink is a filesystem entry that points to another path. The kubelet switches `..data` to the new version with an atomic rename. That switch lets a new open find newly published bytes instead of a file being rewritten while it is read. It does not make two separate opens a transaction: if the switch falls between the opens, a reader can observe a username from one version and a password from another.

In the JVM, Boot's `ConfigDataEnvironmentPostProcessor` processes configuration data early, before the application context builds the `DataSource` bean. The `configtree:` import is resolved by `ConfigTreeConfigDataLocationResolver` and loaded by `ConfigTreeConfigDataLoader` into a `ConfigTreePropertySource`. These startup operations run on the thread starting Spring Boot. When the JDBC configuration binds the properties and configures the `DataSource`, the pool gets credential values for its own use, not a subscription to the files.

### What Happens After a Write

The kubelet can detect Secret changes through a watch, which is a stream of API updates, or through a configured cache or direct retrieval strategy. Publication is eventually consistent: an accepted API write does not mean every node has published the new files at that instant. The delay includes change detection and the kubelet's synchronization work. Different replicas can see the new files at different times.

File access and application configuration are separate events. A process that opens the file after the symlink switch can read the new bytes. A process holding an already-open file descriptor still refers to the old file. In either case, the configuration tree does not cause Boot to rebind an existing `DataSource` and recreate its pool when the kubelet updates the directory. The simple operational contract for this application is to read credentials at startup and replace the Pods to pick up a new credential.

### See It Yourself

Inspect the volume on a running Pod without printing either value. The image must have a shell and `ls`. Supply the name of one of the Pods listed by the first command.

```bash
kubectl -n invoicing get pods -l app=invoice-api
pod_name="replace-with-a-running-pod-name"
kubectl -n invoicing exec "$pod_name" -- \
  sh -c 'ls -la /run/secrets/invoice-db'
```

Look for the two visible file names and the `..data` link. In a disposable namespace, update the Secret and repeat the listing until the `..data` target changes. The link shows publication, not a Java reload or a successful database login. To see the other side in a local debugger, set a breakpoint in `ConfigTreeConfigDataLoader.load` and start Boot with a temporary directory containing dummy values. You can watch the import resolve before the `DataSource` is created without inspecting a live credential.

**Key points**
- The API server stores the Secret; the kubelet fetches it and prepares the mount.
- An atomic `..data` switch publishes a file version, not an application refresh.
- Boot loads configuration during startup; an existing pool is not rebound by a changed file.
- API acceptance, file publication, and database authentication are distinct checkpoints.

## Rotate Without Breaking Traffic

Credential rotation means introducing a replacement, moving consumers to it, and then revoking the old one. Changing a PostgreSQL role's password in place is a poor fit for this three-replica example if all replicas must keep serving traffic. An existing database session can keep working after a password change, but a pool that opens a new connection with the old password can fail. Under load, pool growth or connection replacement exposes failures a quiet smoke test may miss.

For a planned rotation, provision a second login role with the same required permissions, preferably by giving both login roles membership in the same narrowly scoped database role. This gives you an overlap in which either credential can open new connections. Verify the new login and its permissions before exposing it to production traffic. You are paying for an extra credential during the overlap, so give that overlap an owner and an end time.

For this handoff, use a readiness check that keeps each replacement Pod unready until it has opened a fresh PostgreSQL connection and passed a representative operation. Use a rolling update with `maxUnavailable: 0` and capacity for at least one surge Pod. The example manifest has no database-aware readiness check: manual checks after applying it do not hold back Service traffic or old-Pod scale-down.

```mermaid
flowchart TD
    A["New login valid"]
    S["Versioned Secret created"]
    R["New Pods roll out"]
    V{"Replacement passes its database readiness check?"}
    K["Leave replacement unready and keep old login valid"]
    D["Route traffic to ready replacements and drain old Pods"]
    X["Revoke old login"]
    A --> S
    S -->|"Update Pod template with the new Secret and readiness check"| R
    R --> V
    V -->|"no"| K
    V -->|"yes"| D
    D -->|"all old consumers have moved off the login"| X
```

1. **New login valid** means PostgreSQL accepts the new role and that role has the rights needed by the service. Keep the old role available while checking the new one.
2. **Versioned Secret created** means the new username and password are stored together in a separate object. Leave the old object unchanged.
3. **New Pods roll out** when you change `secretName` in the Pod template. Replacements configure their own pools from the new object; old Pods still refer to the old object.
4. **Replacement passes its database readiness check?** is evaluated for each new Pod. Healthy old Pods cannot satisfy the check for a replacement.
5. On **no**, that replacement stays unready. Keep the old login valid, investigate the failure, and revert the template if necessary.
6. On **yes**, the replacement can receive Service traffic once Ready, and the Deployment can scale down old Pods as replacements become available. Allow old Pods to finish work and close their pools, and account for any other workload using the old login.
7. **Revoke old login** only after all consumers have moved off it. A rollback that still references the old credential is no longer viable once that credential is revoked.

Create a versioned replacement rather than editing `invoice-db` in place. Here the rotation process supplies the two replacement files:

```bash
rotation_dir="${HOME}/.local/share/invoice-db-rotation"
kubectl -n invoicing create secret generic invoice-db-v2 \
  --from-file="spring.datasource.username=${rotation_dir}/username" \
  --from-file="spring.datasource.password=${rotation_dir}/password"
```

Then change the volume reference in the Deployment. This fragment shows the replacement `volumes` entry under `spec.template.spec`; leave the container mount unchanged.

```yaml
volumes:
  - name: db-credentials
    secret:
      secretName: invoice-db-v2 # The template change starts a rollout.
      defaultMode: 0440
      items:
        - key: spring.datasource.username
          path: spring.datasource.username
        - key: spring.datasource.password
          path: spring.datasource.password
```

Apply the manifest, observe the rollout, and check fresh PostgreSQL connections from the replacement Pods. If you mount a single mutable Secret instead, updating it by itself does not change the Pod template. An explicit `kubectl -n invoicing rollout restart deployment/invoice-api` requests replacement Pods, but it does not provide the rollback isolation of two separate Secret names.

One mount choice can defeat file updates even before the JVM gets involved. A `subPath` mount attaches one path from the volume at a chosen container location. Here's the tempting version when you only want a password file:

```yaml
volumeMounts:
  - name: db-credentials
    mountPath: /run/secrets/db-password
    subPath: spring.datasource.password # This mount does not receive Secret updates.
    readOnly: true
```

Mount the whole projected directory instead. Use `items` on the volume to restrict which files the directory contains.

```yaml
volumeMounts:
  - name: db-credentials
    mountPath: /run/secrets/invoice-db # New opens can see newly published files.
    readOnly: true
```

Rollouts have a database cost as well. While both generations run, their connection pools can overlap. Budget database connections for the old Pods, the replacement Pods, and any terminating Pods that still hold sessions. Watch connection counts and authentication errors during the handoff rather than starting several credential rotations at once. For emergency revocation after a suspected compromise, a long overlap may be unacceptable. Shorten it deliberately and accept the service risk rather than calling a compromised login safe until the rollout finishes.

**Key points**
- Validate a second database login before sending replacement Pods any traffic.
- Change the versioned Secret reference to rotate and keep a rollback path during the overlap.
- A `subPath` mount does not receive Secret updates; mount the directory and select keys with `items`.
- Account for overlapping pools, and revoke the old login only after its consumers are gone.

## What a Secret Is NOT

```mermaid
flowchart LR
    S["Kubernetes Secret"]
    P["Storage protection"]
    A["Access boundaries"]
    R["Rotation workflow"]
    S -->|"requires"| P
    S -->|"requires"| A
    S -->|"requires"| R
```

1. **Kubernetes Secret** stores and delivers sensitive bytes. The object alone does not enforce the three protections shown beside it.
2. **Storage protection** determines whether someone who reads the backing database or its backups can recover Secret values.
3. **Access boundaries** determine which users and workloads can obtain credentials, through direct API reads or by controlling a Pod.
4. **Rotation workflow** determines when a replacement credential reaches consumers and when the issuer stops accepting the old one.

### Not Encryption

A manifest with `data` is not safe to paste into a ticket, commit to Git, or print in a pipeline log. This command is the wrong way to check whether the Secret exists. It prints the stored values in encoded form:

```bash
# Wrong for an existence check: prints recoverable credential values.
kubectl -n invoicing get secret invoice-db -o yaml
```

Use output that contains only the object name for that check:

```bash
# Prints the resource name, not its fields.
kubectl -n invoicing get secret invoice-db -o name
```

Changing the output format reduces disclosure to the terminal and its logs; it is not a reduction in the caller's permissions. Protect the API access path and confirm how your cluster encrypts stored Secrets and protects backups. Don't assume that configuring encryption rewrites every existing stored object: verify the migration procedure for your cluster.

### Not a Namespace-Level Vault

Kubernetes role-based access control, or RBAC, grants verbs such as `get` on resources such as Secrets. Restrict who can read Secrets directly. Also restrict who can create or change workloads in the namespace. A user who can create a Pod that mounts a Secret may be able to read the value from inside that Pod even without direct permission to call `get` on Secrets, unless other controls prevent the mount or block the workload.

This command checks the direct API permission of your current identity. It does not check every indirect path:

```bash
kubectl auth can-i get secret/invoice-db -n invoicing
```

The kubelet needs access to prepare the mount. Your Java service does not need its own API access for that purpose. Limit interactive access to its containers too: an authorized `exec` session can expose what the running process can access. Putting every team in one namespace and denying only direct Secret reads is not sufficient isolation.

### Not a Credential Issuer or Reload System

Creating `invoice-db-v2` does not create a PostgreSQL user, renew anything on a schedule, or revoke `invoice-db`. It does not notify the application that its pool needs rebuilding. Those are separate responsibilities of the database administration process and the workload rollout.

A native Secret is a reasonable fit for a credential that can be rotated with a controlled rollout. If policy requires short-lived credentials, per-instance issuance, or automatic renewal without replacing Pods, pick an issuer and a consumption path designed for that lifecycle. Copying an externally issued value into a Secret still leaves a Kubernetes copy to protect and a consumer that has to adopt replacements.

**Key points**
- Base64 makes bytes transportable, not confidential.
- Secret access includes indirect routes through workload creation and container access.
- A Secret distributes a credential; its issuer and consumers own issuance, renewal, and revocation.

## Putting It All Together

For `invoice-api`, keep the JDBC URL and the Secret reference in the reviewed configuration. Keep the username and password out of the image and manifest. Mount those two files only in the container that uses them. Let Boot bind them once at startup, then treat rotation as replacing consumers rather than expecting a file update to rebuild live state.

When a deployment fails, find the first boundary that did not work. Start with the Pod's state and events, not with a command that exposes credential values. A Pod whose container never started can't have a useful Spring Boot startup error. A container that started and can read the files still might not reach PostgreSQL or pass authentication.

```mermaid
flowchart TD
    P{"Application container started?"}
    E["Inspect Pod events"]
    B{"Boot loaded configuration and completed startup?"}
    L["Inspect startup logs"]
    D{"Fresh database connection works?"}
    F["Check database path and login"]
    R["Check representative operation"]
    P -->|"no"| E
    P -->|"yes"| B
    B -->|"no"| L
    B -->|"yes"| D
    D -->|"no"| F
    D -->|"yes"| R
```

1. **Application container started?** separates failures in Pod preparation from failures in the application. Check the container state rather than assuming that the existence of a Pod means the JVM ran.
2. On **no**, **Inspect Pod events**. Look for a missing Secret, a missing key, or another mount error. If the problem is scheduling or image startup, fix that instead of changing the credential.
3. On **yes**, check whether **Boot loaded configuration and completed startup**. Readable mounted files do not establish that the application finished initializing.
4. On **no**, **Inspect startup logs**. If the failure is in configuration loading, check the `configtree:` location, file names, and permissions without logging the values.
5. On **yes**, **Fresh database connection works?** checks whether a new connection from a replacement Pod reaches PostgreSQL and authenticates. An already-open session is not evidence that the new login works.
6. On **no**, **Check database path and login**. Distinguish connection failures, such as an incorrect host, from authentication failures. Verify the intended role and credential through the database administration process.
7. On **yes**, **Check representative operation**. Authentication proves the login works, not that it can perform the queries and writes the service actually needs.

Pod events and JVM logs are often enough to locate the boundary. Use the actual Pod name from `kubectl get pods`. Treat application logs as sensitive if the application has ever logged its configuration.

```bash
kubectl -n invoicing get pods -l app=invoice-api
pod_name="replace-with-the-pod-name"
kubectl -n invoicing describe pod "$pod_name"
kubectl -n invoicing logs "$pod_name" -c invoice-api
```

The steady-state rule is simple: pin each rollout to one credential version, prove it can open a fresh database connection, and keep the previous version valid only for as long as rollback and draining require. That gives operators three independently observable states: the Secret exists, the workload adopted it, and the database accepts it.

**Key points**
- Debug in order: Pod preparation, Boot configuration, then fresh database authentication.
- Check a representative operation before promoting a credential rotation.
- Retire the old credential after draining consumers, not merely after an API write succeeds.
