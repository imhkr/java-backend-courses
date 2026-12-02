# Network Policies

Your `orders-api` service has two callers. Pods in the `edge` namespace forward checkout requests to it on TCP port `8080`. A reporting job in the `analytics` namespace has no reason to call it, but a developer discovers that the job can reach the same endpoint.

A namespace groups Kubernetes resources and gives their names a scope. It does not, by itself, separate their networks. If the cluster routes traffic between the two Pods and nothing filters it, the reporting job can connect. Leaving `orders-api` off the public internet does not change that.

You isolate the order Pods in both directions, then write down the few connections they need. The edge Pods can call them. The order Pods can query the cluster’s DNS service, which resolves names to addresses, and connect to PostgreSQL. The reporting job can no longer open a new connection to the order API.

The first rollout teaches you why that list has to be precise. The API starts, but a fresh database connection fails: your egress rule permits PostgreSQL on `5432`, yet the API cannot resolve the database name. Once you allow and verify DNS, checkout works without restoring unrestricted outbound access.

**A Kubernetes NetworkPolicy declares which network connections may enter or leave selected Pods, provided the cluster’s networking implementation enforces it.**

## Start With the Connections You Need

A connection has an initiator and a destination. *Egress* is traffic leaving a Pod; *ingress* is traffic entering it. For a new TCP connection from one Pod to another, both sides have to permit it: the source’s egress and the destination’s ingress. If a side is not isolated in that direction, NetworkPolicy does not restrict it. Reply traffic for an allowed connection is implicitly permitted. You do not need a reverse rule for the TCP reply or for PostgreSQL results.

A *label* is a key-value pair on an object. A *selector* matches objects by their labels. A policy’s `spec.podSelector` selects the Pods it governs, called its targets, in the policy’s own namespace. Selectors inside rules identify *peers*: sources for ingress and destinations for egress. In a Deployment, which manages copies of a Pod, put the workload labels under `spec.template.metadata.labels`. A label on the Deployment object does not label its Pods.

Draw the intended connections before writing YAML. For this example, assume the edge Pods and the database are not already isolated in the directions they need. If they are, their own policies must also permit their side of the connection.

```mermaid
flowchart LR
    Edge["Edge Pods"] -->|"TCP 8080 allowed"| Orders["Orders Pods"]
    Analytics["Analytics Pods"] -->|"TCP 8080 blocked"| Orders
    Orders -->|"UDP and TCP 53 allowed"| DNS["Cluster DNS Pods"]
    Orders -->|"TCP 5432 allowed"| DB["PostgreSQL Pods"]
```

1. **Edge Pods** initiate TCP connections to **Orders Pods** on `8080`. The order Pods’ ingress policy recognizes the intended callers.
2. **Analytics Pods** try the same destination and port. No ingress rule on **Orders Pods** permits that source, so new connections are blocked.
3. **Orders Pods** query **Cluster DNS Pods** on `53`. The policy permits UDP and TCP because DNS can use both.
4. **Orders Pods** initiate TCP connections to **PostgreSQL Pods** on `5432`. PostgreSQL can return results on those connections without a separate reverse rule.

Isolation is directional and is decided per Pod. If at least one policy selects a Pod for ingress, that Pod becomes ingress-isolated. Egress works independently. Once a direction is isolated, the explicit allowances are the *union* of the rules in all policies selecting that Pod for that direction. Implicit allowances, such as replies to permitted connections and traffic between a Pod and its own node, do not require a matching rule. There is no first match, last match, or explicit deny rule that wins. A second policy can widen access but cannot subtract access granted by the first.

Think of NetworkPolicy as a control at the network and transport layers: it can distinguish addresses, protocols, and ports, not HTTP methods, user identities, or the contents of a SQL statement. That makes it useful for shrinking the set of workloads that can establish a connection. It also tells you what not to put in the connection plan: “may cancel its own order” is a rule for the application, not for a packet filter.

**Key points**
- Check source egress and destination ingress separately for each new connection.
- The policy target selector matches Pods only in the policy’s namespace.
- Allow rules add together; another policy can widen the result.

## Write the Orders Policies

Use a dedicated `orders` namespace for this example. The first manifest selects every Pod there by using `podSelector: {}`. It explicitly names both policy types and supplies no allow rules. The next manifest adds only the connections from the drawing. Keeping the baseline and the allowances separate makes it easier to review which teams or manifests are granting access. The baseline is not a safeguard against an overly broad allow rule.

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny
  namespace: orders
spec:
  podSelector: {}
  policyTypes:
    - Ingress
    - Egress
```

The allowances below assume namespace names `edge`, `data`, and `kube-system`, and Pod labels `app: edge-proxy`, `app: postgresql`, and `k8s-app: kube-dns`, respectively. The DNS label is common, not guaranteed. The built-in namespace label `kubernetes.io/metadata.name` matches the namespace’s name. Verify the Pod labels and the resolver path in your cluster before applying the policies.

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: orders-api
  namespace: orders
spec:
  podSelector:
    matchLabels:
      app: orders-api
  policyTypes:
    - Ingress
    - Egress
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: edge
          podSelector:
            matchLabels:
              app: edge-proxy
      ports:
        - protocol: TCP
          port: 8080
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - protocol: UDP
          port: 53
        - protocol: TCP
          port: 53
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: data
          podSelector:
            matchLabels:
              app: postgresql
      ports:
        - protocol: TCP
          port: 5432
```

The order API matches both policies. Other Pods in `orders` match the baseline but do not inherit the API’s permissions. The ingress rule checks that the peer Pod has the right label **and** belongs to `edge`, then checks the protocol and port. Each egress rule also pairs a specific peer with specific ports. DNS does not get access on `5432`, and PostgreSQL does not get access on `53`.

```mermaid
flowchart TD
    Base["default-deny"] -->|"selects all"| All["Pods in orders"]
    Allow["orders-api policy"] -->|"selects by app label"| API["Orders API Pods"]
    All -->|"includes"| API
    API -->|"networking implementation combines matching allowances"| Effective["Isolated with listed allowances"]
```

1. **default-deny** selects all **Pods in orders** and isolates them for ingress and egress without adding any allow rules.
2. **orders-api policy** selects **Orders API Pods** by the `app` label and contributes the explicit allowances.
3. **Pods in orders** includes **Orders API Pods**, so the baseline also selects those Pods.
4. The networking implementation combines the matching allow rules for the **Orders API Pods**. The result is **Isolated with listed allowances**, not a conflict between an allow policy and a deny policy.

### Lists Change the Meaning

The two selectors under one peer entry are an intersection: both must match. A dash starts another peer entry, and peer entries are alternatives. This valid manifest looks similar to the intended rule, but admits all Pods in `edge` and Pods labeled `app: edge-proxy` in `orders`, the policy’s own namespace. The port restriction still applies to both branches.

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: orders-api-too-broad
  namespace: orders
spec:
  podSelector:
    matchLabels:
      app: orders-api
  policyTypes:
    - Ingress
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: edge
        - podSelector: # Wrong: a new list entry makes this an alternative.
            matchLabels:
              app: edge-proxy
      ports:
        - protocol: TCP
          port: 8080
```

Do not apply that manifest. The correct `orders-api` manifest puts both selectors under a single `from` entry. If the broad policy is already present, adding the correct policy does not undo it. Remove or narrow the broad policy itself. The same list rule applies to egress peers under `to`.

Another distinction worth reviewing in diffs is `ingress: []` versus `ingress: [{}]`. With `Ingress` in `policyTypes`, the first isolates the selected Pods and supplies no ingress allowances. The second supplies one ingress rule with neither source nor port restrictions, which allows all ingress under NetworkPolicy. The brackets look similar; the effect is opposite.

**Key points**
- Use one peer entry to require both a namespace label and a Pod label.
- Keep each destination together with the ports it needs.
- Remove a broad allowance at its source; a narrow policy cannot override it.

## Under the Hood

The `NetworkPolicy` object is desired state: it describes the traffic you want allowed, not the packet rules themselves. The *control plane* exposes and stores Kubernetes objects. The *data plane* moves packets and makes forwarding decisions. The networking implementation connects the two. A cluster can provide working Pod networking and accept NetworkPolicy objects without enforcing them. The API server does not delay its response until packet filtering is active.

The Kubernetes API specifies which traffic should be allowed, but it does not require a particular packet-filtering engine. To trace an actual implementation, consider Cilium using eBPF, which lets verified programs execute at hooks in the Linux kernel. The sequence below shows the separation between applying the object, programming a node, and checking a packet. The arrow from the API server to the Cilium agent represents an event delivered on an existing watch, not a request the API server makes to configure the node.

```mermaid
sequenceDiagram
    participant CLI as kubectl
    participant API as API server
    participant AG as Cilium agent
    participant DP as Linux data plane
    participant POD as Orders Pod
    CLI->>API: Apply a NetworkPolicy change
    Note over API: Validate and persist the change
    par Apply response
        API-->>CLI: Acknowledge the write
    and Watch and reconciliation
        API-->>AG: Deliver change on existing watch
        AG->>DP: Update endpoint policy
    and Independent packet processing
        POD->>DP: Send a packet for a new connection
        Note over DP: Check current policy and let the packet continue or drop it
    end
```

1. **kubectl** requests a change to the `NetworkPolicy` object, not directly to a machine’s packet filter.
2. The **API server** validates and persists the change. The apply response does not wait for watch delivery or node enforcement.
3. Independently of the apply response, the **Cilium agent** receives the stored change through an existing watch. A *watch* is a stream of changes to API resources, so the agent does not have to poll for each edit.
4. The **Cilium agent** combines the change with workload identity and endpoint state, then updates policy in the **Linux data plane**. An *endpoint* here is the networking implementation’s representation of a workload interface.
5. The **Orders Pod** can send a packet for a new connection before, during, or after that update.
6. The **Linux data plane** evaluates the packet against the policy active at its hook when the packet arrives. The note shows what happens to the packet, not a message back to the Pod. Passing this hook does not guarantee passing at the destination.

### From Selectors to Packet Decisions

When the node networking agent starts, it learns relevant cluster state from the Kubernetes API and continues watching for updates. When a Pod’s network interface is set up, the implementation associates that endpoint with workload identity and can attach the appropriate data-plane programs. Policy and endpoint state continue to change independently. Changing a namespace label, changing a policy, and replacing a Pod can all change the effective permission set without restarting `orders-api`.

In Cilium, security identities represent sets of labels. That lets the agent resolve a selector to identities ahead of packet processing. Multiple Pods can share an identity; they do not need separate copies of an equivalent rule simply because their IP addresses differ. The agent turns allowances into endpoint policy state that the kernel can look up in eBPF maps, which are data structures shared between user-space code and kernel programs. An IP packet carrying TCP or UDP has IP addresses and transport port numbers, not a copy of `app: postgresql`. The data plane uses identity information associated with the traffic rather than reading Kubernetes objects to recover that label for each packet.

Suppose the application has already resolved the PostgreSQL Service name. A *Service* provides a stable destination for a changing set of backend Pods. The Java database client opens a socket, and the kernel emits the first TCP packet. The networking stack has to select a backend and apply policy along the path. The order of address translation and policy enforcement is implementation-dependent; do not generalize a packet capture at one hook into a rule about all clusters. In the selector-based database rule, the intended peer is the PostgreSQL workload, not the Service object or whatever IP you happened to observe in a capture.

The source node’s data plane can check the order endpoint’s egress against the database peer identity, destination protocol, and port. Where the destination is ingress-isolated, its data plane checks the destination endpoint’s ingress too, using the source identity. The checks run at kernel data-plane hooks, not in application code or through a Kubernetes API request. A connection-tracking table records flow state so the networking implementation can recognize reply traffic. That is why you allow the outbound connection to `5432` but do not write an inbound order rule for the client’s temporary port.

There are two different time scales to debug. A packet lookup uses the rules available at its hook at that moment. Updating those rules is an asynchronous job driven by watches and node-local processing. A large rollout can change endpoint membership while an edit changes the policy that selects those endpoints. Different nodes can briefly enforce different revisions. The API does not report a universal instant when all nodes have finished; observe the data plane and test with fresh connections rather than treating a successful apply as that signal.

### See It Yourself

On a cluster running Cilium, locate both the caller and the target Pods. For the expected orders ingress denial, monitor the agent on the target Pod’s node. If you suspect an analytics egress denial instead, monitor the source node. When probing through a Service with multiple backends, identify the backend used or monitor the candidate destination nodes. If Cilium is installed in `kube-system` with `k8s-app=cilium`, use the following commands to locate the agents. Set `CILIUM_AGENT_POD` to the selected agent’s name before running the monitor.

```bash
kubectl -n analytics get pod analytics-check -o wide
kubectl -n orders get pods -l app=orders-api -o wide
kubectl -n kube-system get pods -l k8s-app=cilium -o wide

kubectl -n kube-system exec "$CILIUM_AGENT_POD" -- \
  cilium-dbg monitor --type drop
```

Look for the test connection’s addresses and destination port, and check whether the reported reason is a policy denial. Capture on the node likely to enforce the denial: for an ingress denial, that can be the destination Pod’s node rather than the test Pod’s node. If your cluster uses a different implementation, use its own flow or drop diagnostics. `kubectl describe networkpolicy` shows what is stored; it is not a verdict on an individual packet.

**Key points**
- The API server stores intent; the networking implementation enforces it on nodes.
- Selectors are resolved before packet handling; the packet path does not query the API server.
- A successful apply does not prove convergence or a packet verdict.

## Debug the Failure You Actually Have

Start with a fresh connection. A running Java process may already have a pooled database connection, and a client may reuse an existing HTTP connection. Whether a policy change terminates an established connection is implementation-dependent. A JVM can also cache a successful DNS lookup. An old client session can therefore appear healthy while a replacement Pod cannot resolve or connect to the database. Test the path a new Pod will actually use.

A timeout is evidence about timing, not proof of a policy denial. A broken resolver, a wrong port, a missing Service backend, and a silent packet drop can all look like an application going quiet. Split the path into checks that have different failure modes.

```mermaid
flowchart TD
    Start["Fresh connection fails"] --> DNS["Resolve the destination"]
    DNS -->|"Lookup fails"| Resolver["Inspect resolver path"]
    DNS -->|"Address returned"| TCP["Try TCP to that IP and port"]
    TCP -->|"Handshake fails"| Path["Check endpoints and policy verdicts"]
    TCP -->|"Handshake succeeds"| App["Check TLS and application response"]
```

1. At **Fresh connection fails**, reproduce from a Pod with the actual caller’s namespace and labels, using a client that does not reuse its previous connection.
2. In **Resolve the destination**, check whether that Pod can resolve the name it uses. A successful lookup gives you an address, not proof that the address accepts traffic.
3. If the lookup fails, **Inspect resolver path**: read the Pod’s resolver configuration, check the actual DNS destination, and verify that both needed DNS transports are allowed.
4. If an address is returned, **Try TCP to that IP and port** from the same Pod. Using the IP tests connection establishment without another hostname lookup.
5. If the handshake fails, **Check endpoints and policy verdicts**. Confirm there is a backend listening and inspect both source egress and destination ingress for the attempted connection.
6. If the handshake succeeds, **Check TLS and application response**. The connection is established; a certificate error, HTTP `403`, or database login failure points to a different layer.

Set `ORDERS_POD` to the name of the specific order Pod you are testing. These commands use `cat`, `nslookup`, and an `nc` implementation that supports `-z` and `-w`. If the image lacks them, use a diagnostic container in the same Pod where your operational controls allow it; that container shares the Pod’s network. Otherwise use a dedicated test workload with equivalent policy selectors and DNS settings. After the lookup, set `POSTGRES_SERVICE_IP` to a returned PostgreSQL Service address, not the resolver address printed by `nslookup`.

```bash
kubectl -n orders exec "$ORDERS_POD" -- cat /etc/resolv.conf
kubectl -n orders exec "$ORDERS_POD" -- \
  nslookup postgresql.data.svc.cluster.local
kubectl -n orders exec "$ORDERS_POD" -- \
  nc -z -w 3 "$POSTGRES_SERVICE_IP" 5432
kubectl -n data get endpointslices \
  -l kubernetes.io/service-name=postgresql -o wide
```

The commands assume the cluster DNS domain is `cluster.local` and the Service is named `postgresql`. An *EndpointSlice* records backend addresses for a Service. Confirm the backend addresses are present and check endpoint readiness if the Service has no usable destination. If `/etc/resolv.conf` points to a node-local DNS cache rather than the expected cluster DNS path, adapt the rule to that deployment and networking implementation. Do not fix a resolver mismatch by permitting unrestricted egress.

### Keep the Rollout Reversible

Inventory dependencies before isolating a running application. A small allowlist often misses connections made only during startup or failure: a database pool opening replacement sockets, a client refreshing credentials, or a telemetry exporter reconnecting. Under load, blocked connections can occupy request threads or database pool waiters until their timeouts expire. Retrying every failed checkout can turn a missing rule into a backlog. Keep connection timeouts bounded and watch connection errors and pool wait time during the rollout.

A namespace-wide baseline has a namespace-wide effect. Test it in a staging namespace or on a deliberately scoped workload before applying it to a shared production namespace. A multi-document apply is not a transaction, and applying the allowances first is not a guarantee of zero interruption: an allow policy itself isolates the Pods it selects in the listed directions. Prepare the complete rule set for the canary, verify it, and have the previous policy manifests ready to restore. If a required path breaks, restore the known working policy set rather than adding a broad exception you may forget to remove.

**Key points**
- Test fresh connections from the actual caller identity; pools and caches can hide a break.
- Debug name resolution, TCP, and application behavior as separate steps.
- Stage isolation with a rollback plan and monitor connection failures under load.

## What NetworkPolicy Is NOT

```mermaid
flowchart TD
    Need["What must be controlled?"]
    Need -->|"Who may open a connection"| Net["NetworkPolicy"]
    Need -->|"Who may perform an action"| Auth["Application authorization"]
    Need -->|"TLS or HTTP routing"| Route["TLS endpoint and routing"]
    Need -->|"External hostnames or node traffic"| Extra["Implementation-specific controls"]
```

1. Start at **What must be controlled?** and name the decision you need to make before choosing where to enforce it.
2. For who may open a connection, **NetworkPolicy** can restrict which workloads reach a destination port.
3. For who may perform an action, **Application authorization** checks the authenticated caller and the operation being requested.
4. For TLS or HTTP routing, **TLS endpoint and routing** handles encryption, certificates, and where requests go. Admitting a packet does none of those things.
5. For external hostnames or node traffic, **Implementation-specific controls** cover needs beyond the portable Pod policy model. Evaluate their behavior on your chosen cluster.

### Not Application Authorization

The rule that permits `edge-proxy` to reach port `8080` permits a network connection, not just `POST /orders`. NetworkPolicy cannot tell which shopper the proxy represents or whether that shopper owns an order. Keep authentication and authorization in the Java application, and keep the database’s own access checks in place. NetworkPolicy narrows which workloads can try; it does not decide whether a request is legitimate.

Pod labels are also not credentials. If a principal can create Pods with `app: edge-proxy` in `edge`, that principal can create a workload matching the peer selector. That makes control over workload creation and label changes in trusted namespaces part of the security design.

### Not TLS or HTTP Routing

Allowing TCP `8080` does not encrypt traffic, issue certificates, or direct `/orders` to a backend. A Service can give callers a stable address, and a gateway can route requests, but neither is the policy peer in the example. If the edge proxy starts reaching the order API from a different set of Pods, review which peers the order Pods actually see. The original browser is not necessarily the source of the TCP connection to the API.

### Not a Portable Firewall for Every Path

The standard object has no hostname selector. An `ipBlock` matches an address range, not the name in a DNS query. Pinning an external provider to an IP observed today can break on address rotation or admit unrelated services on the same range. If external hostname restrictions are a requirement, use a control designed for that, such as an egress proxy, and verify how direct traffic is prevented from bypassing it.

There are also limits to treating this API as a host firewall. Traffic between a Pod and the node it runs on is exempt from normal Pod isolation. A Pod configured with `hostNetwork: true` shares the node’s network, and how policy handles that Pod depends on the implementation. Test these paths explicitly if they matter to your boundary; a passing Pod-to-Pod test does not establish a rule for node traffic.

**Key points**
- Network reachability does not grant permission to perform an application action.
- NetworkPolicy does not provide encryption or request routing.
- Hostnames, local-node traffic, and host-networked workloads need separate evaluation.

## Putting It All Together

Save the baseline and correct allowlist as `orders-default-deny.yaml` and `orders-api-networkpolicy.yaml`. Use a test cluster or a prepared `orders` namespace, with the edge, order, and database workloads and the DNS path already in place. The `edge-check` Pod is a controlled test caller in `edge` with the `app: edge-proxy` label. The `analytics-check` Pod is in `analytics`. Both have `curl`. Do not give a diagnostic Pod a trusted label in production unless you intend to grant it the same network access as the trusted workload.

```mermaid
flowchart LR
    Inspect["Inspect selectors"] --> Apply["Apply candidate policies"]
    Apply --> Allow["Verify allowed paths"]
    Allow --> Deny["Verify blocked caller"]
    Deny --> Review["Review verdicts and promote"]
```

1. **Inspect selectors**: compare the manifests with the live namespace names and Pod templates. Verify which workloads your probes actually represent.
2. **Apply candidate policies** in the prepared environment. Record the result, but do not interpret an object write as enforcement.
3. **Verify allowed paths** with fresh connections. The edge caller must reach the API, and the order Pod must resolve and connect to PostgreSQL.
4. **Verify blocked caller** by trying the same API endpoint from `analytics`. Check the reason for failure rather than accepting any nonzero exit as proof.
5. **Review verdicts and promote** only after the positive and negative results agree with the connection plan. Repeat on multiple nodes when validating a production rollout.

First inspect the inputs and validate the manifests. A server-side dry run submits the objects for API validation and admission without persisting them. It cannot tell you which packets would pass.

```bash
kubectl -n edge get pods -l app=edge-proxy --show-labels
kubectl -n orders get pods -l app=orders-api --show-labels
kubectl -n data get pods -l app=postgresql --show-labels
kubectl -n kube-system get pods -l k8s-app=kube-dns --show-labels

kubectl apply --dry-run=server \
  -f orders-default-deny.yaml -f orders-api-networkpolicy.yaml
kubectl apply -f orders-default-deny.yaml -f orders-api-networkpolicy.yaml
kubectl -n orders describe networkpolicy orders-api
```

Then probe both callers against the same Service, here named `orders-api`. The URL uses `/` because the question is whether the HTTP server can be reached, not whether that route implements an operation. These commands intentionally omit `curl --fail`: an HTTP `401` or `404` still proves a connection reached an HTTP server. For a functional checkout smoke test, use a route with a known successful response and verify that it actually exercises the database.

```bash
kubectl -n edge exec edge-check -- \
  curl -sS --noproxy '*' --connect-timeout 3 --max-time 5 \
  -o /dev/null -w 'HTTP %{http_code}\n' \
  http://orders-api.orders.svc.cluster.local:8080/

kubectl -n analytics exec analytics-check -- \
  curl -sS --noproxy '*' --connect-timeout 3 --max-time 5 \
  -o /dev/null -w 'HTTP %{http_code}\n' \
  http://orders-api.orders.svc.cluster.local:8080/
```

Confirm that `analytics-check` can resolve the order Service. Ideally, establish that it can connect in the test environment before isolation, then check again after enforcement. Otherwise, a broken resolver or an unrelated analytics egress rule can make the negative probe pass for the wrong reason. If the blocked caller gets an HTTP response, confirm which backend answered and check for a broad peer entry, another policy granting ingress to that backend, or missing enforcement. If the namespace-wide baseline still applies, a missing `app: orders-api` label removes the API allowlist; it does not open ingress to analytics. If neither caller gets an HTTP response, repair the allowed path before trusting the negative result.

The finished rollout has a useful property: you can explain a successful connection from the manifests and a failed one from an observed verdict. Keep those two checks with the deployment so the next change to an edge Pod label, database location, or resolver does not quietly invalidate the design.

**Key points**
- Validate object syntax and real packet behavior separately.
- Test that required connections succeed and unintended connections fail for the expected reason.
- Keep policy probes with the deployment as workload labels and dependencies change.
