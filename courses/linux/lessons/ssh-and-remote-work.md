# SSH and Remote Work

At 09:12, the checkout API starts returning errors after a release. Its Java process runs on `app01`, a Linux host in a private network. Your laptop cannot connect to it directly. You need to see what the running process reports before anyone restarts it and loses the evidence.

The first attempt gets as far as a prompt asking whether to trust an unfamiliar server. A teammate suggests accepting it and copying a private key to the public entry host so you can make the next connection. Both shortcuts make the commands work. Neither tells you whether you reached the right machine, and the second leaves a credential on a machine that does not need it.

The better route starts with verified identities for both hosts. Your laptop connects through `ops-gateway`, an entry host that can reach `app01`, but authenticates to `app01` using a private key that stays on your laptop. You run a read-only command under your own account and capture the result locally.

Then you need to inspect a Java diagnostic endpoint that listens only on `app01` itself. Instead of making that endpoint reachable from the network, you give your laptop a temporary local port that carries requests to it through the authenticated connection.

**SSH, or Secure Shell, is a protocol that authenticates a remote host, encrypts the connection, and lets an authorized user run commands or carry other traffic through it.**

## Know Which Machine You Trust

An SSH session answers two different questions. First, the client asks, “Am I talking to the server I intended to reach?” Then the server asks, “May this client log in as this user?” Both answers can involve public-key cryptography, but they use different key pairs. The server owns its **host key**. You own your **user key**. A public key can be shared; its matching private key is used to prove possession without being sent to the other side.

A **bastion**, also called a jump host, is a machine that can reach a network you cannot reach directly. In this example, `ops-gateway` can open a network connection to `app01` on port 22. With OpenSSH’s `ProxyJump`, your laptop uses that connection to speak SSH to `app01` itself. A **fingerprint** is a short digest of a public key that you can compare with an independently supplied value.

```mermaid
flowchart LR
    Laptop["Laptop"]
    Gateway["ops-gateway"]
    App["app01"]
    Service["Checkout Java process"]
    Laptop -->|"Outer SSH connection"| Gateway
    Gateway -->|"TCP connection to port 22"| App
    Laptop -.->|"Inner SSH connection through gateway"| App
    App -->|"Local access under account permissions"| Service
```
1. `Laptop` opens the outer SSH connection to `ops-gateway`. It verifies the gateway’s host key and authenticates to the gateway account.
2. `ops-gateway` opens a TCP connection to port 22 on `app01` on the laptop’s behalf. TCP provides the byte stream over which the inner connection runs.
3. `Laptop` starts the inner SSH connection to `app01` through that byte stream. It verifies `app01` independently and authenticates to its account. The gateway relays encrypted inner traffic; it does not need the user’s private key.
4. Commands on `app01` can inspect the `Checkout Java process` only to the extent that the remote account’s permissions allow. A successful login does not grant permission to read every service log or control the process.

OpenSSH stores trusted host keys in a file commonly named `~/.ssh/known_hosts`. An entry says which public key the client expects for a host. At first contact, get the expected key or fingerprint from a trusted inventory, an administrator over a separate channel, or the host console. The fingerprint printed by the connection prompt comes from the server you just reached. It is useful for comparison, not as independent evidence.

For this environment, assume the operations team distributes verified host-key entries for `ops-gateway.example.com` and `app01.internal`. Install those entries in `~/.ssh/known_hosts` before connecting. If an expected key changes, stop and check whether the host was rebuilt or the key was rotated. Deleting a saved key and retrying throws away the evidence of a mismatch.

Generate an Ed25519 user key if your organization permits that key type. Use a passphrase, and have the administrators register the `.pub` file for your named account on both hosts. Do not send the file without `.pub`.

```bash
install -d -m 700 "$HOME/.ssh"
ssh-keygen -t ed25519 -f "$HOME/.ssh/id_ed25519_checkout" -C "checkout-ops"
```

An **SSH agent** is a local process that can sign on behalf of an unlocked key. It can spare you repeated passphrase prompts. **Agent forwarding** exposes access to that signing service on the remote host for the lifetime of a connection. A sufficiently privileged process there may be able to ask it to sign while the connection is open. Using a local agent is not the same as forwarding it. `ProxyJump` needs no forwarded agent.

**Key points**
- A host key identifies the server; a user key authenticates the account holder.
- Verify each host’s key independently, including the bastion’s.
- `ProxyJump` keeps target authentication on your laptop without copying keys or forwarding the agent.

## Run the Command You Mean

Start by giving the route a name. Put the connection details in `~/.ssh/config` so your incident commands say what you intend to do, not how to reach the machine.

```sshconfig
Host ops-gateway
    HostName ops-gateway.example.com
    User maya
    IdentityFile ~/.ssh/id_ed25519_checkout
    IdentitiesOnly yes
    StrictHostKeyChecking yes
    ForwardAgent no

Host checkout-prod
    HostName app01.internal
    User maya
    ProxyJump ops-gateway
    IdentityFile ~/.ssh/id_ed25519_checkout
    IdentitiesOnly yes
    StrictHostKeyChecking yes
    ForwardAgent no
```

`Host` matches the alias you type; `HostName` supplies the actual destination. `IdentitiesOnly yes` limits which user identities OpenSSH offers to the configured ones, which matters when a local agent holds several keys. `StrictHostKeyChecking yes` makes an unknown or changed host key a failure rather than an incident-time decision. Set these options on both aliases: the jump host is a separate SSH connection with its own configuration.

A **pseudo-terminal**, or PTY, presents a remote process with a terminal-like device. Programs can then detect an interactive terminal, and terminal input such as Ctrl-C can behave as it does at a local prompt. Allocate one for an interactive tool that needs it. For a captured command, use `-T` to disable PTY allocation. Without a PTY, remote standard output and standard error can travel separately.

```mermaid
flowchart LR
    Shell["Local shell"]
    Client["ssh client"]
    Remote["Remote shell"]
    Command["journalctl"]
    Capture["Local log file"]
    Diagnostic["Local standard error"]
    Shell -->|"Starts ssh with command text"| Client
    Client -->|"Sends command text"| Remote
    Remote -->|"Starts log reader"| Command
    Command -->|"Standard output via ssh"| Capture
    Command -->|"Standard error via ssh"| Diagnostic
```
1. `Local shell` starts the `ssh client` with the remote command as one argument. It also opens the `Local log file` if the command line contains `>` outside the quoted remote command.
2. The `ssh client` sends the command text to `Remote shell` after the connection and authentication succeed.
3. `Remote shell` parses the command and starts `journalctl`, which reads the service’s journal entries if the account has access.
4. `journalctl` sends standard output back through SSH. The local shell’s redirection places it in the `Local log file`; no copy is created on `app01`.
5. `journalctl` sends standard error back separately to `Local standard error`. The SSH client can also write its own connection diagnostics there, so read the error before deciding which side failed.

For the first inspection, use a time window and a line limit. Here `checkout.service` is the name of the systemd unit that manages the Java process, and the account already has approved access to its logs.

```bash
ssh -T checkout-prod \
  'journalctl -u checkout.service --since "15 minutes ago" -n 200 --no-pager' \
  > checkout-app01.log
```

The remote host interprets `15 minutes ago` using its clock. The local shell creates or truncates `checkout-app01.log` before the SSH client connects. A zero-byte file, therefore, does not prove the host returned no entries. Check the command’s exit status and standard error. Use a new filename if you need to preserve an earlier capture.

The local and remote shells each get a turn at parsing. In the first command below, the laptop expands `$HOSTNAME`, or expands it to an empty string if it is unset. In the second, the laptop passes `hostname` as plain command text and `app01` reports its own name.

```bash
ssh -T checkout-prod "printf '%s\n' \"$HOSTNAME\""  # Wrong: local expansion.
ssh -T checkout-prod 'hostname'                    # Right: run on app01.
```

The outer single quotes make the distinction clear for a fixed command. They do not provide a general way to pass arbitrary strings into a remote program: an SSH command is command text for a remote shell, not a remote argument array. Do not interpolate untrusted input into that text. For automation that accepts input, use a fixed remote program with an explicit input format and validate what it reads.

**Key points**
- Configure stable aliases separately for the bastion and destination.
- Use `-T` for captured commands; allocate a PTY only when a terminal is needed.
- The local shell interprets syntax outside the quoted command; the remote shell interprets the command it receives.
- A local output file can exist even when SSH never connected.

## Under the Hood

Consider `ssh -T checkout-prod 'systemctl is-active checkout.service'`. OpenSSH’s client executable is `ssh`; the server daemon that accepts SSH connections is `sshd`. The command does not start by looking for `systemctl`. It starts by resolving the destination alias and establishing a path to its SSH listener.

A **channel** is a logical stream inside an authenticated SSH connection. A session channel can carry a command’s input and output. A forwarding channel carries bytes to another network destination. With `ProxyJump`, the gateway leg uses a forwarding channel, while the target leg uses a session channel. They serve different purposes even though both use SSH.

```mermaid
sequenceDiagram
    participant Laptop as Laptop ssh
    participant Gate as Gateway sshd
    participant Target as Target sshd
    participant Shell as Remote shell
    Laptop->>Gate: Verify host and log in
    Laptop->>Gate: Request forwarding to app01
    Gate->>Target: Open TCP connection
    Laptop->>Target: Begin target key exchange through gateway
    Target-->>Laptop: Send host key and exchange signature
    Note over Laptop: Verify signature and trusted host key
    Laptop->>Target: Complete key exchange and activate negotiated keys
    Laptop->>Target: Prove user key possession
    Laptop->>Target: Open session and request exec
    Target->>Shell: Start shell with command
    Shell-->>Target: Return output and status
    Target-->>Laptop: Send output and exit status
```
1. `Laptop ssh` connects to `Gateway sshd`, verifies the gateway’s host identity, and authenticates as `maya`. A failure here prevents any connection to the target.
2. `Laptop ssh` asks `Gateway sshd` for a forwarding channel to `app01`. The gateway checks whether this connection is allowed to forward to that destination.
3. `Gateway sshd` opens the TCP connection to `Target sshd`. The gateway can resolve and reach the private name even if the laptop cannot.
4. `Laptop ssh` and `Target sshd` exchange protocol and cryptographic negotiation messages over the relayed connection and begin key exchange.
5. During key exchange, `Target sshd` sends its host public key and signs exchange data with the private host key. `Laptop ssh` verifies the signature and checks the public key against its trusted entry before completing the exchange. The peers then use the negotiated keys for the target connection.
6. `Laptop ssh` proves possession of the authorized user key with a signature. `Target sshd` checks that the key is permitted for `maya` and that the signature is valid.
7. `Laptop ssh` opens a session channel and sends an execution request containing `systemctl is-active checkout.service`. Because of `-T`, it sends no request for a PTY.
8. `Target sshd` starts `Remote shell` under `maya`’s identity with the command string. The shell runs `systemctl`, which asks the systemd service manager about the unit.
9. `Remote shell` supplies the command’s output and completion status to `Target sshd`. The daemon can carry standard output and standard error separately because no PTY was allocated.
10. `Target sshd` sends the output and exit status to `Laptop ssh`. The client writes the streams to local file descriptors and returns the remote exit status when it receives one. SSH errors use status `255`; a remote program can itself return `255`, so the number alone is not conclusive.

### What Exists Before You Connect

Before you connect, each server must have a reachable SSH listener. It can be owned by `sshd` or by a socket-activation service that starts `sshd` on demand. The servers have host keys and authentication policy, the gateway has a route to `app01`, and the target has an account and a way to look up its authorized user keys. The Java service starts independently under its systemd unit. Opening an SSH connection does not start, attach to, or otherwise change the Java process.

At connection time, OpenSSH uses operating-system sockets for network streams and processes for server-side connection and session work. The remote command runs as a process under the authenticated user identity. A command such as `systemctl is-active` does not run on an SSH worker thread inside the JVM. It queries the service manager; its output describes the unit state, not whether the application is serving requests correctly.

### Why Channels Have Limits

Each channel has its own identifier and receive **window**, a count of how many bytes the other side may send before it needs more credit. A receiver replenishes credit as it takes data. This stops one sender from writing unlimited data into a receiver that cannot keep up.

The window is not a promise that channels have independent bandwidth. They can share a TCP connection. If packets are lost or the path is saturated, a large transfer and a small diagnostic request can both wait. The bastion also spends resources on each path: it holds sockets, moves bytes, and encrypts and decrypts the outer leg. The inner target connection is still encrypted as it passes through the bastion.

### See It Yourself

Use `ssh -G` to inspect the client’s effective configuration without connecting. It prints settings, not proof that the route is reachable. Then use verbose mode and save diagnostics separately from the remote command’s output.

```bash
ssh -G checkout-prod |
  awk '$1 == "hostname" || $1 == "user" || $1 == "proxyjump" || $1 == "identityfile"'

ssh -vv -T checkout-prod 'systemctl is-active checkout.service' \
  > checkout-state.txt 2> checkout-ssh-trace.txt
```

In the trace, look in order for the proxy connection, host-key verification, accepted authentication, and the session command. When the connection fails, find the last phase that succeeded before changing any setting. A failure verifying `app01` is not evidence of a bad user key, and a forwarding refusal is not evidence that the Java service is down. Treat the trace as internal data: it can include hostnames, usernames, paths, and key fingerprints.

**Key points**
- The bastion forwards the target connection; it does not authenticate you to the target.
- Host verification precedes user authentication, and both precede command execution.
- Remote commands run in processes under the remote account, not inside the JVM.
- Channel windows bound in-flight data without giving streams independent network capacity.

## Keep Diagnostics Narrow Under Load

The checkout application has a Spring Boot management endpoint, an HTTP interface for operational information. In this example the application already includes Actuator, the endpoint library, and puts its management listener on a separate port. Only `health` is exposed over HTTP by this configuration. **Loopback** is a host-local network address; another host cannot connect directly to a listener bound only to `127.0.0.1`.

```yaml
management:
  server:
    address: 127.0.0.1
    port: 8081
  endpoints:
    web:
      exposure:
        include: health
```

A **local port forward** makes `ssh` listen on the laptop and open a connection from the SSH target when a local client connects. In `-L 127.0.0.1:18081:127.0.0.1:8081`, the first address and port belong to the laptop. The second address and port are interpreted on `app01`, the SSH destination, not on the bastion.

```mermaid
flowchart LR
    Curl["Local curl"]
    Listener["Laptop port 18081"]
    Channel["SSH forwarding channel"]
    Target["app01 sshd"]
    Health["Java health port 8081"]
    Curl -->|"Open local TCP connection, then send HTTP request"| Listener
    Listener -->|"Request a channel on accept; relay bytes after confirmation"| Channel
    Channel -->|"Request destination TCP connection, then relay bytes"| Target
    Target -->|"Connect to app01 loopback before relaying HTTP"| Health
    Health -.->|"Response returns through sshd, the channel, and the listener"| Curl
```
1. `Local curl` opens a TCP connection to `Laptop port 18081`, which is bound to loopback on the laptop, then sends its HTTP request on that socket.
2. On accepting the TCP connection, the laptop’s SSH client requests an `SSH forwarding channel` on the existing target SSH connection. No new SSH login is needed.
3. `app01 sshd` checks its forwarding policy and, if allowed, tries to connect to `Java health port 8081` on `app01`’s loopback interface.
4. Once the destination connection succeeds and `app01 sshd` confirms the channel is open, the laptop’s SSH client relays the HTTP request bytes over that channel.
5. `Java health port 8081` sends an HTTP response back through `app01 sshd`, the `SSH forwarding channel`, and `Laptop port 18081` to `Local curl`. An HTTP response proves the forwarding path worked for that request; its status and body determine what the application reported.

The wrong approach binds the local listener on every IPv4 interface. If local firewall rules and routing allow it, other machines can then use your tunnel. The right approach binds it only to loopback. Run only the second command for this diagnostic.

```bash
ssh -N -L 0.0.0.0:18081:127.0.0.1:8081 checkout-prod  # Wrong: network-facing bind.

ssh -N -T -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:18081:127.0.0.1:8081 checkout-prod     # Right: laptop loopback only.
```

`-N` tells SSH not to run a remote command. `ExitOnForwardFailure=yes` makes initial forwarding setup fail visibly, for example when the local port is already taken. It does not preflight the Java listener. Access to the target port is checked when the client actually uses the forward. Leave SSH running in the foreground so you can see errors and stop the forward when you finish.

```bash
curl --noproxy '*' --connect-timeout 3 --max-time 10 \
  --silent --show-error --include \
  http://127.0.0.1:18081/actuator/health
```

`--noproxy '*'` keeps this loopback request away from a configured HTTP proxy. The connection timeout applies to the client connection, which here goes to a local socket. The overall timeout also bounds the wait for the remote endpoint. `--include` shows the HTTP status along with the body: `401` can mean authentication is required, `503` can be a health response, and neither is a reason to widen the bind address or weaken application security.

A tunnel does not add authentication to the HTTP endpoint. Other processes on your laptop can also connect to the local listener. The application sees a connection opened from `app01`, not the original laptop address. If the service relies on loopback alone for access, a tunnel grants the SSH account a path into that trust boundary. Give accounts only the forwarding permissions they need. If policy blocks forwarding, use the approved management path instead of working around it.

Under load, a single read-only command is usually a better starting point than an unbounded log stream. Following logs across many hosts keeps remote processes and SSH sessions open and pushes output through the bastion. Repeated health checks can also do real work if health indicators query dependencies. Bound the window, avoid reconnect loops, and stop the tunnel once you have the answer. For routine checks across many instances, use the existing monitoring or deployment system rather than a laptop full of SSH sessions.

**Key points**
- The listen side of `-L` is on your laptop; the connect side is on the SSH destination.
- Bind diagnostic forwards explicitly to loopback and close them after use.
- Successful forwarding setup does not prove the application endpoint is reachable.
- Bound logs, request time, and concurrent connections during an incident.

## What SSH Is NOT

```mermaid
flowchart TD
    Need["What do you need"]
    Host["Verify and reach a host"]
    Work["Keep approved work running"]
    Deploy["Apply a repeatable change"]
    Session["Verified SSH session"]
    Supervisor["Service supervisor or job system"]
    Pipeline["Deployment pipeline"]
    Need --> Host
    Need --> Work
    Need --> Deploy
    Host --> Session
    Work --> Supervisor
    Deploy --> Pipeline
```
1. `What do you need` separates a connectivity problem from a workload-lifetime problem or a release-management problem.
2. `Verify and reach a host` leads to `Verified SSH session`: authenticate the host, authenticate the user, and perform the scoped inspection.
3. `Keep approved work running` leads to `Service supervisor or job system`: choose something that owns the workload after your laptop disconnects.
4. `Apply a repeatable change` leads to `Deployment pipeline`: put the artifact, authorization, health checks, and rollback procedure in a workflow others can inspect and rerun.

### Not a Shortcut Around Host Identity

If SSH reports a host-key mismatch, changing client verification settings will not tell you whether the host was rebuilt, the alias points to the wrong machine, or an untrusted system answered. Review the currently stored entry, then compare the replacement against a trusted source. `ssh-keygen -F` reads the local trust file; it does not contact either host.

```bash
ssh-keygen -F ops-gateway.example.com -f "$HOME/.ssh/known_hosts"
ssh-keygen -F app01.internal -f "$HOME/.ssh/known_hosts"
```

During a legitimate rotation, update the entry through the approved process and make the normal connection again. Handle bastion and target changes independently. Getting through the bastion does not make a changed target key acceptable.

### Not a Process Supervisor

A **process supervisor** owns a workload’s lifecycle: it starts the process, tracks its state, and can apply restart policy. An SSH session is an access path. Running `java -jar checkout.jar &` from an SSH shell is not a substitute for the service’s configured startup. Backgrounding changes shell scheduling; it does not give the process a restart policy, a known service identity, or a dependable place for logs.

If a connection drops while a command runs, do not assume the command stopped or finished. Its behavior depends on the terminal, open streams, signals, and how the process handles them. Reconnect and check the actual state before retrying a command with side effects. If the task must outlive your laptop, use the approved supervisor or job system from the start.

### Not a Deployment Pipeline

A **deployment pipeline** records and coordinates the steps that move a known build into an environment. An interactive SSH session does not record the artifact version or decide whether the previous version should be restored. A shell loop that copies a JAR and restarts every host can also turn one broken instance into a fleet-wide outage.

SSH can still be an underlying transport in an approved workflow. For a one-host diagnosis, direct access is useful because you can see the host and narrow the question quickly. For a release, use the system that records what changed, controls how many instances change at once, and checks the result.

**Key points**
- A host-key warning calls for independent verification, not a weaker client policy.
- A disconnected SSH client tells you nothing definitive about a remote command’s outcome.
- Use SSH for scoped access; use supervisors and pipelines for durable work and repeatable changes.

## Putting It All Together

Return to the checkout incident. You need three separate observations: whether you can reach the expected host, whether its service manager considers the Java unit active, and whether the application reports health. None of those observations substitutes for the other two.

```mermaid
flowchart TD
    Trust["Connect with verified host keys"]
    Stop["Stop and verify host identity"]
    Inspect["Check unit and bounded logs"]
    Tunnel["Open loopback forward"]
    Probe["Request application health"]
    Finish["Close forward and record results"]
    Trust -->|"Host key untrusted"| Stop
    Trust -->|"Both hosts verified and login succeeds"| Inspect
    Inspect -->|"HTTP health needed"| Tunnel
    Inspect -->|"Enough evidence or access denied"| Finish
    Tunnel -->|"Forward established"| Probe
    Tunnel -->|"Setup fails"| Finish
    Probe -->|"Record response or failure"| Finish
```
1. `Connect with verified host keys` starts with the approved alias and trust entries for both servers.
2. If a host key is untrusted, `Stop and verify host identity` means confirming the key or host change before retrying. If both hosts verify and login succeeds, move to `Check unit and bounded logs`.
3. At `Check unit and bounded logs`, read the service state and capture a short log window. If you need HTTP evidence, go to `Open loopback forward`. If you have enough evidence or lack log access, go to `Close forward and record results`; record the access limit rather than trying to bypass it.
4. `Open loopback forward` creates the temporary laptop listener. If setup succeeds, go to `Request application health`. If setup fails, go to `Close forward and record results` and note the setup error separately from the application state.
5. `Request application health` tests the actual path to the application. Record the HTTP result, or that the request never got an HTTP response, then go to `Close forward and record results`.
6. At `Close forward and record results`, stop any running SSH forward, preserve captures in the approved location, and distinguish observed facts from what remains unknown.

Run the state and log checks separately. `systemctl is-active` can return a nonzero status for a unit that is not active. Chaining the log command with `&&` would skip the logs in precisely the case where they may explain the failure.

```bash
ssh -T checkout-prod 'systemctl is-active checkout.service'

ssh -T checkout-prod \
  'journalctl -u checkout.service --since "15 minutes ago" -n 200 --no-pager' \
  > checkout-app01-0912.log
```

If the unit reports `active` but the health request returns `503`, record that systemd reports the unit active and the request received HTTP `503`. Check the response body, if available, before attributing the status to an Actuator health result. Read the response your access allows and correlate it with the bounded logs. If forwarding is refused, you have learned only that the path was denied or could not be opened. Do not write “checkout is down” when the evidence says “I could not reach its health port.”

A useful handoff names the host, the time window and time zone, the command that produced each observation, and any access or network failure. That gives the next engineer a place to start without asking them to repeat your connection, increase the log volume, or restart a process you have not yet diagnosed.

**Key points**
- Verify identity, inspect the service manager, then check application health if needed.
- Collect logs even when the unit is not active; avoid chaining the two checks with `&&`.
- Close temporary access paths and report observations separately from conclusions.
