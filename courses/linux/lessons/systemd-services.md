# systemd Services

You start the Ledger API from an SSH session with `java -jar ledger.jar`. A request to `/version` returns `ledger-v1`, so you put the command in the background and move on. The next morning, the host reboots for maintenance. Linux comes back; Ledger does not. Nobody told the host to start it.

You add a boot script. Now Ledger returns after a reboot, but when the Java process exits with an error an hour later, the script has already finished. To recover, someone has to find the error, start a fresh process, and make sure they did not accidentally start a second copy.

You replace the script with a file called `ledger.service`. It tells `systemd`, the host’s service manager, which executable to run, which account to run it under, and when to try again after a failure. The same configuration governs the process whether it starts at boot or an operator starts it after a deployment.

That leaves one important question: when the manager reports that Ledger started, can clients send it traffic? Not necessarily. Starting the Java executable and getting a working HTTP response are different events. You will verify each one separately.

**A systemd service is a unit, or named object managed by systemd, that defines how the manager starts, tracks, stops, and optionally restarts a program and its processes.**

## From a Shell Command to a Service

This command is useful when you want to try a jar by hand. It is not a deployment procedure:

```bash
/usr/bin/java -jar /opt/ledger/ledger.jar & # Backgrounds Java without registering a service.
```

The shell starts Java without waiting for it to finish. The `&` does not record a boot policy, arrange a restart, or give a future operator a stable name for the running process. Even if the JVM survives your SSH session, it will not survive a reboot.

On a Linux host booted with systemd, the system manager runs as PID 1, the first userspace process. `systemctl` is the command-line client you use to ask that manager to act. You give it a unit name such as `ledger.service`, not a process ID that changes on each restart.

A **target** is a unit that groups other units, often to represent a boot milestone. `multi-user.target` represents a normal multi-user system. Enabling Ledger for that target tells the manager to pull Ledger into a future boot that reaches the target. Starting Ledger tells the manager to act on the current boot.

```mermaid
flowchart LR
    O["Operator"] -->|enable| L["Boot link"]
    L --> B["Future boot pulls in Ledger"]
    O -->|start| S["Start job"]
    S --> J["Ledger JVM on this boot"]
```
1. The **Operator** runs `enable` to create the **Boot link**. This changes persistent configuration; it does not need to launch Java.
2. The **Boot link** makes **Future boot pulls in Ledger** possible: when the target is activated, the manager picks up the linked service as a dependency.
3. The **Operator** runs `start` to request a **Start job**, a piece of work the manager queues for this boot.
4. The **Start job** launches the **Ledger JVM on this boot** if the service is not already running. This does not establish a boot policy.

The distinction matters during maintenance. You can stop an enabled service without changing what happens on the next boot. You can also start a disabled service for a one-off test. `enable --now` deliberately does both jobs: enable it and start it.

A **unit file** is the configuration on disk. A running service is the manager’s current state for that unit. Editing the file changes neither the already-running JVM’s command line nor its environment. You will use separate commands to load the new definition and replace the process.

**Key points**
- `start` changes runtime state; `enable` changes what a future boot pulls in.
- A unit name stays the same when the service gets a new PID.
- Backgrounding a command does not give it a boot or restart policy.

## Write the Service Unit

Use a small Spring Boot app so you can observe two different things. `/version` identifies the code that answered. A **readiness probe** is a separate HTTP check for whether the application considers itself ready to receive traffic. This demo has no database and owns no business data.

Save this as `src/main/java/com/example/ledger/LedgerApplication.java`:

```java
package com.example.ledger;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class LedgerApplication {
    public static void main(String[] args) {
        SpringApplication.run(LedgerApplication.class, args);
    }
}

@RestController
class LedgerVersionController {
    @GetMapping("/version")
    String version() {
        return "ledger-v1";
    }
}
```

Use Java 25 and a Gradle 9 release that supports running on Java 25. In `settings.gradle`, name the project:

```groovy
rootProject.name = 'ledger'
```

In `build.gradle`, use Spring MVC for the route and Spring Boot Actuator for the readiness endpoint. Actuator is Boot’s library for exposing operational information such as health.

```groovy
plugins {
    id 'java'
    id 'org.springframework.boot' version '4.2.0'
}

repositories {
    mavenCentral()
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

dependencies {
    implementation platform('org.springframework.boot:spring-boot-dependencies:4.2.0')
    implementation 'org.springframework.boot:spring-boot-starter-webmvc'
    implementation 'org.springframework.boot:spring-boot-starter-actuator'
}

tasks.named('bootJar') {
    archiveFileName.set('ledger.jar')
}
```

Put the app settings in `src/main/resources/application.yml`. Loopback address `127.0.0.1` keeps the demo reachable from this host only. Graceful shutdown gives requests already in progress time to finish. The 25-second setting applies to each Spring shutdown phase, not to the JVM’s entire shutdown.

```yaml
server:
  address: 127.0.0.1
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

Save the following as `ledger.service` alongside the build files. You will install it in `/etc/systemd/system/`, where administrators put system-wide unit definitions.

```properties
[Unit]
Description=Ledger API
StartLimitIntervalSec=60s
StartLimitBurst=5

[Service]
Type=exec
User=ledger
Group=ledger
WorkingDirectory=/opt/ledger
StateDirectory=ledger
StateDirectoryMode=0750
# Run Java directly so the manager tracks the JVM itself.
ExecStart=/usr/bin/java -jar /opt/ledger/ledger.jar
Restart=on-failure
RestartSec=5s
TimeoutStopSec=35s
KillMode=control-group
StandardOutput=journal
StandardError=journal
NoNewPrivileges=yes
ProtectSystem=strict
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
```

`[Unit]` describes the unit and sets a limit on start attempts. `[Service]` defines execution and supervision. `[Install]` tells `systemctl enable` where to create a boot link; `WantedBy=` does not, by itself, start the unit.

`ExecStart=` names the executable and supplies its arguments. The manager does not run this line through a shell. Do not append `&` or `> ledger.log` and expect shell behavior. `Type=exec` tells the manager to wait for successful execution of the Java executable before treating the launch as successful. Java reading the jar is a later event.

Use the dedicated `ledger` account so the JVM does not run as root. Keep the installed jar and its directory owned by root so that the service cannot rewrite the code it will run next time. If a future version needs to persist files, `StateDirectory=ledger` gives it a designated writable directory without making the application directory writable.

```mermaid
flowchart LR
    M["systemd"] --> J["Ledger JVM as ledger"]
    J --> A["Read-only jar under /opt/ledger"]
    J --> S["Writable state under /var/lib/ledger"]
    J --> T["Private temporary files"]
```
1. **systemd** launches the **Ledger JVM as ledger** using the configured user and group. The process gets the service account’s permissions, not the operator’s.
2. The **Ledger JVM as ledger** reads the **Read-only jar under /opt/ledger**. File ownership and `ProtectSystem=strict` prevent the service from modifying the deployment.
3. The **Ledger JVM as ledger** can write to **Writable state under /var/lib/ledger**. The manager creates it before launch and exempts it from the read-only restriction. The demo does not write there.
4. The **Ledger JVM as ledger** can use **Private temporary files** through `PrivateTmp=yes`. For example, the embedded web server can use `/tmp` without depending on files placed in the operator’s `/tmp`.

`NoNewPrivileges=yes` prevents the service and its children from gaining new privileges by executing another program. `ProtectSystem=strict` makes most of the filesystem read-only from the service’s point of view. These restrictions can expose assumptions that went unnoticed in a shell: an app that writes beside its jar or reads a temporary file made by a different service needs a deliberate file location before it will work here.

**Key points**
- Give `ExecStart=` a foreground executable; let systemd supervise it.
- Keep code root-owned and put application writes in a designated directory.
- Treat sandbox settings as part of the app’s runtime contract and test with them enabled.

## Under the Hood

### From `systemctl start` to an HTTP listener

Run `sudo systemctl start ledger.service`. The client sends a request using D-Bus, the message protocol used by the manager’s control interface. The method is `StartUnit` on `org.freedesktop.systemd1.Manager`. The manager loads the unit definition if needed and works out what has to start and in what order. It queues jobs and returns a reference to the requested job. By default, `systemctl start` waits for that job’s result; accepting the request is not the same as finishing it.

The manager also sets up a **control group**, or **cgroup**: a kernel-maintained group of processes used for tracking and resource control. On a typical host using cgroup v2, this service goes under `/system.slice/ledger.service`. A child process normally inherits its parent’s cgroup membership, so a helper started by Java remains part of the service even if its parent later exits. The main PID tells systemd which process is the JVM; the cgroup tells it which other processes belong to the workload.

```mermaid
sequenceDiagram
    participant S as systemctl
    participant M as PID 1
    participant C as Child
    participant K as Kernel
    participant J as JVM
    S->>M: Request StartUnit
    M-->>S: Return job path
    M->>K: Prepare service cgroup
    M->>C: Launch execution child
    C->>K: Call execve for java
    par Manager observes execution
        K-->>M: Exec pipe reaches EOF
        M-->>S: Report start job success
    and Application initializes
        K-->>J: Run Java image in same PID
        J->>K: Bind and listen on port 8080
        J->>J: Mark readiness accepting
    end
```
1. **systemctl** calls `StartUnit` on **PID 1**. **PID 1** returns the job path so **systemctl** can match the eventual result to its request.
2. **PID 1** prepares the service cgroup with the **Kernel** and launches the **Child** that will run the configured command. The execution setup puts the process in the service cgroup and applies the user, working directory, and other settings before Java runs.
3. The **Child** calls `execve` on the **Kernel**. This system call replaces the process’s executable image with `/usr/bin/java`; it does not allocate a new PID for the **JVM**.
4. In the manager branch, successful execution closes the child’s end of a pipe marked close-on-exec. **PID 1** observes the resulting end-of-file as part of its launch handshake for `Type=exec`, then reports start job success to **systemctl**. It does not wait for an HTTP request.
5. In the application branch, the **Kernel** runs the **JVM** in the same PID. The **JVM** opens the jar, initializes the app, and asks the **Kernel** to bind and listen on port 8080. The manager and application branches are not ordered relative to each other.
6. The **JVM** marks readiness as accepting once Spring Boot completes startup, including any application runners. Until then, the existence of a listener does not establish that the readiness endpoint will report success.

This is why a missing `/usr/bin/java` and a missing `/opt/ledger/ledger.jar` fail at different points. In the first case the manager cannot execute the program. In the second it can execute Java, but Java then reports that it cannot open the jar and exits. To diagnose the second case, read the process’s output, not just the result of `systemctl start`.

In the servlet app, Spring Boot creates embedded Tomcat during `onRefresh()` but removes its connectors there. A connector is the web server component that listens for network connections. After the Spring singletons are built, `WebServerStartStopLifecycle` starts the server during `finishRefresh()` and the port opens. The JVM owns the web server’s request threads. PID 1 runs its own event loop, handling jobs, timers, and process events; it does not run a supervisor thread for each request or infer application readiness from the listener.

The manager also sets up the process’s standard output and standard error. With `StandardOutput=journal` and `StandardError=journal`, those streams go to `systemd-journald`, the host’s journal collector. You can retrieve records for `ledger.service` across multiple JVM PIDs instead of finding a new log file for every launch.

### From `systemctl stop` to process exit

`systemctl stop` queues a stop job. This unit has no separate stop command, so the manager sends `SIGTERM`, the normal termination signal, to the service’s processes. `KillMode=control-group` makes this a service-wide operation rather than a request to the main PID alone.

On `SIGTERM`, the JVM runs its shutdown hooks. Spring Boot closes the application context and asks Tomcat to stop accepting new requests and let in-flight work finish. PID 1 observes process exit separately. If processes are still present after the unit’s stop timeout, systemd sends `SIGKILL` by default. The JVM cannot catch that signal to finish a response or run cleanup.

### See It Yourself

Once the service is installed and started, inspect the manager’s view. On a cgroup v2 host, read the group’s process list while Ledger is running:

```bash
systemctl show ledger.service \
  -p LoadState -p UnitFileState -p ActiveState -p SubState \
  -p Result -p MainPID -p ControlGroup

group_path=$(systemctl show --property=ControlGroup --value ledger.service)
test -n "$group_path" && cat "/sys/fs/cgroup${group_path}/cgroup.procs"

sudo journalctl -u ledger.service -b -n 40 -o short-monotonic --no-pager
```

Compare `MainPID` with the PIDs directly in the cgroup. Then find the manager’s start message and the app’s Tomcat startup messages in the journal for this boot. The monotonic timestamps measure time since boot, so those records are easier to compare even if the wall clock changes. Finally, make the readiness request shown later. That request checks a boundary neither the PID list nor the journal can prove is working now.

**Key points**
- The start job, the Java process, the HTTP listener, and readiness are different milestones.
- `Type=exec` checks execution of the configured binary, not whether that binary loaded the application.
- The cgroup lets the manager track and stop the workload beyond its main PID.

## Design for Failure and Load

`Restart=on-failure` handles a JVM that exits unsuccessfully without an operator asking it to stop. A nonzero exit, an unclean signal such as `SIGSEGV`, or a service operation timeout can qualify. A normal exit with status zero does not. If an operator requests a stop, the manager does not treat that stop as a reason to bring the service back.

A restart policy needs a limit. If Ledger cannot open its jar, restarting immediately only repeats the error, starts another JVM, and generates more log traffic. `RestartSec=5s` puts time between attempts. `StartLimitBurst=5` and `StartLimitIntervalSec=60s` allow five starts in the interval before the manager refuses another. Manual starts are subject to the limit too; it is not a counter reserved for crashes.

```mermaid
flowchart TD
    A["Ledger JVM exits"] --> B{"Was it an intentional manager stop?"}
    B -->|Yes| C["Leave it stopped"]
    B -->|No| D{"Does on-failure match?"}
    D -->|No| E["Do not restart"]
    D -->|Yes| F["Wait five seconds"]
    F --> G{"Does the start limit permit it?"}
    G -->|Yes| H["Attempt another start"]
    G -->|No| I["Leave the unit failed"]
```
1. When **Ledger JVM exits**, the manager asks **Was it an intentional manager stop?** A yes leads to **Leave it stopped** because an explicit stop takes precedence over automatic recovery.
2. A no leads to **Does on-failure match?** If the policy does not match, for example after an ordinary exit with status zero, the manager chooses **Do not restart**.
3. If the policy matches, **Wait five seconds** gives the host a pause instead of relaunching Java as quickly as it can.
4. Next, **Does the start limit permit it?** leads to **Attempt another start** if there is room in the budget or **Leave the unit failed** if the limit has been reached.

A unit that has exhausted its start budget does not schedule a new attempt just because the interval later passes. Fix the cause first, then clear the failed state and start-rate counter if you need to try again immediately:

```bash
sudo journalctl -u ledger.service -b -n 50 --no-pager
# After repairing the cause, clear the failed state and start counter.
sudo systemctl reset-failed ledger.service
sudo systemctl start ledger.service
```

### Leave room outside the Java heap

An overloaded JVM may stop answering promptly while its PID stays alive. Restart rules based on process exit do not detect that. A **heap** is the memory the JVM uses for Java objects; it is only part of the memory charged to the service’s cgroup. Threads, native libraries, and other JVM allocations need space too. Setting `-Xmx1g` next to `MemoryMax=1G` leaves no planned room outside the heap.

If Ledger must share a host with other services, you can add a **drop-in**, a small file that overrides part of the main unit. The following example is `/etc/systemd/system/ledger.service.d/memory.conf`. Its numbers illustrate the relationship between the limits; they are not sizing recommendations.

```properties
[Service]
MemoryHigh=768M
MemoryMax=1G
# Clear the old command before supplying its replacement.
ExecStart=
ExecStart=/usr/bin/java -Xmx512m -jar /opt/ledger/ledger.jar
```

`MemoryHigh=` applies reclaim pressure and can slow the workload down before it hits the hard limit. `MemoryMax=` is the hard boundary; if the kernel cannot reclaim enough memory, it can kill a process in the cgroup. `-Xmx512m` leaves some room below that boundary, but it does not guarantee enough room. Watch total cgroup memory and request latency under realistic traffic before adopting either limit. Higher latency may be your first sign of pressure, well before a JVM exits.

### Give shutdown a measured budget

The 35-second manager timeout gives this demo more time than one 25-second Spring shutdown phase. It is not a guarantee that multiple phases, extra shutdown hooks, or slow requests all finish within 35 seconds. Test a stop with traffic in flight. If an upstream component sends requests, take the instance out of traffic before stopping it; increasing a timeout does not prevent clients from sending new work to an instance you are replacing.

**Key points**
- A restart delay and start limit make repeated failures visible without an endless relaunch loop.
- Size cgroup memory for the whole workload, not just Java objects.
- Measure shutdown under load; the manager’s final deadline can interrupt application cleanup.

## What systemd Is NOT

### An HTTP Readiness Probe

An active service is one the manager considers up. A listening socket means the kernel can accept connection attempts on a port. A successful readiness response means the application answered the probe and reported that it could receive traffic. These checks are useful precisely because they tell you different things.

```mermaid
flowchart LR
    A["Active unit"] --> B["Check the HTTP listener"]
    B --> C{"Readiness response succeeds?"}
    C -->|Yes| D["Send traffic"]
    C -->|No| E["Hold traffic"]
```
1. **Active unit** tells you the manager considers the service up. It prompts **Check the HTTP listener**, not a decision to send traffic.
2. **Check the HTTP listener** means making a request to the app’s readiness URL, then asking **Readiness response succeeds?** A refusal, a timeout, or an unhealthy response does not pass.
3. A yes leads to **Send traffic** for this demo. A no leads to **Hold traffic** and investigate the app or the connection rather than assume the manager’s active state settles it.

```bash
systemctl is-active --quiet ledger.service # Wrong for gating traffic: checks unit state.
```

```bash
# Check the readiness endpoint on the same port that serves /version.
curl --fail --silent --show-error --max-time 2 \
  http://127.0.0.1:8080/actuator/health/readiness
```

Boot’s default readiness group reports the application’s readiness state; it does not automatically check an arbitrary database or remote service. If you add a dependency check later, decide what failure should do. Taking every instance out of traffic when a shared optional dependency is slow can turn a partial failure into a total outage.

### A Dependency Health Check

Dependency ordering tells the manager which job to run first, not whether a remote dependency can serve a request. For example, this line alone does not ask systemd to start `network-online.target`:

```properties
[Unit]
# Order these jobs only if both are already scheduled.
After=network-online.target
```

If a different service genuinely needs configured host networking before its first startup attempt, it can pull the target in and order itself after it:

```properties
[Unit]
# Pull in the boot target and wait for its start job.
Wants=network-online.target
After=network-online.target
```

What “online” means depends on the host’s network manager and the wait-online service it provides. The target does not prove DNS works or that a remote database accepts connections, and it does not monitor later network failures. Ledger binds to loopback, so it does not need this dependency.

### A Rolling Deployment Controller

`systemctl restart ledger.service` stops one instance and then starts it again. No Ledger listener accepts new connections between the old listener closing and the new one opening. The replacement can answer HTTP before it reports readiness, but it should stay out of traffic until the readiness check passes. Graceful shutdown helps requests already running; it does not eliminate the gap between listeners.

A **rolling deployment** replaces instances one at a time while other ready instances serve traffic. It needs more than one instance and something that can direct traffic to the ready ones. systemd can supervise each local process, but a restart on one host does not coordinate that rollout.

**Key points**
- Use an application response, not `is-active`, when deciding whether to route HTTP traffic.
- `Wants=` pulls a unit in; `After=` orders start jobs when both are pending, even if they came from separate transactions.
- A graceful restart of a single instance still has a gap in service.

## Putting It All Together

Use a test host booted with systemd, with Java 25 available at `/usr/bin/java` and port 8080 free. The account-creation example assumes `useradd` and `/usr/sbin/nologin`; use your distribution’s equivalent if needed. Build the jar on a machine with Gradle and copy the artifact to the host if you build elsewhere.

```mermaid
flowchart LR
    A["Build ledger.jar"] --> B["Install jar and unit"]
    B --> C["Reload manager definitions"]
    C --> D["Enable and start ledger.service"]
    D --> E["Check HTTP readiness"]
```
1. **Build ledger.jar** packages the Java app and its settings into a runnable jar. You need this artifact before you can **Install jar and unit**.
2. **Install jar and unit** puts the artifact in `/opt/ledger` and the service definition in `/etc/systemd/system`. The manager can now see the files when you **Reload manager definitions**.
3. **Reload manager definitions** makes the manager read unit configuration from disk. Next, **Enable and start ledger.service** records the boot policy and requests a launch on this boot.
4. **Enable and start ledger.service** gets you a manager-side start result. **Check HTTP readiness** separately to verify that the app can answer on its configured port.

From the project directory, build and install for the first time:

```bash
gradle bootJar

# Run once, if the dedicated account does not already exist.
sudo useradd --system --user-group --no-create-home \
  --shell /usr/sbin/nologin ledger
sudo install -d -o root -g root -m 0755 /opt/ledger
sudo install -o root -g root -m 0644 build/libs/ledger.jar /opt/ledger/ledger.jar
sudo install -o root -g root -m 0644 ledger.service /etc/systemd/system/ledger.service

sudo systemd-analyze verify /etc/systemd/system/ledger.service
sudo systemctl daemon-reload
sudo systemctl enable --now ledger.service
```

`systemd-analyze verify` checks the unit definition and can catch problems such as an unusable executable path. It cannot tell whether Java can read the jar, whether port 8080 is available at launch, or whether a request will work. Check both readiness and the expected version:

```bash
curl --fail --silent --show-error --max-time 2 \
  http://127.0.0.1:8080/actuator/health/readiness
curl --fail --silent --show-error --max-time 2 \
  http://127.0.0.1:8080/version
```

If the first request fails immediately after start, inspect status and the journal before deciding whether startup is still progressing or has failed. If the readiness request succeeds but `/version` does not return `ledger-v1`, you have not yet verified that the intended app is listening.

When you change `ledger.service` or add a drop-in, a common mistake is to stop after this command:

```bash
sudo systemctl daemon-reload # Wrong on its own: the running JVM is unchanged.
```

For example, if you added the memory drop-in, load the new definition and then restart to apply the new Java command line:

```bash
sudo systemctl daemon-reload
sudo systemctl restart ledger.service # The next process uses the updated ExecStart.
```

A jar-only update does not require `daemon-reload`. For this single-host demo, use a maintenance window: stop the service, install the new jar, start it, and repeat both HTTP checks. Stopping first avoids overwriting a jar the running JVM may still need to read.

```bash
sudo systemctl stop ledger.service
sudo install -o root -g root -m 0644 build/libs/ledger.jar /opt/ledger/ledger.jar
sudo systemctl start ledger.service
```

You now have three separate answers during an incident: `systemctl` tells you what the manager is doing, the journal tells you what the process reported, and the HTTP check tells you what a caller can get right now. Use the one that answers your question instead of treating any single green status as proof of all three.

**Key points**
- Validate the unit, load the definition, start the service, and then probe the application.
- `daemon-reload` reads configuration; `restart` replaces the running process.
- After a deployment, verify readiness and the expected version independently.
