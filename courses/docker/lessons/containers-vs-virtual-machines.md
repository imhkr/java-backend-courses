# Containers vs Virtual Machines

Your Spring team ships an invoice service that runs on Java 25. It starts on your laptop, but the test server still has an older JDK, and the deployment script assumes the service lives under `/opt/invoices`. The first question after a failed deployment is no longer “What changed in the service?” It is “Which machine did this actually run on?”

One way to fix that is to give the service a virtual machine, or VM. A VM gets virtual hardware: processors, memory, a disk, and a network card presented by software. It boots its own operating system, including its own kernel, the part of the operating system that manages processes, memory, and access to devices. You install Java and the service inside that operating system.

Another way is to package Java and the service in a Docker image. An image is a read-only template for starting an application, including the files it needs and the command to run. On a Linux Docker host, starting the image does not boot another operating system. It starts a process, a running instance of a program, using the Linux kernel already available to Docker.

Both approaches let you stop relying on the JDK installed on a developer’s laptop. The difference is what you have to ship, boot, and maintain. If you need a different kernel, choose a VM. If you need a repeatable environment for a Java process that can use the available Linux kernel, start by considering a container.

**A Docker container is an isolated environment for one or more processes that uses the operating system kernel of the machine running it rather than booting a kernel of its own.**

## Choose What to Virtualize

```mermaid
flowchart LR
    N["Need a repeatable Java service"] --> V["Virtual machine"]
    N --> C["Docker container"]
    V --> G["Own guest kernel"]
    C --> S["Shared Linux kernel"]
```
1. **Need a repeatable Java service** leads to two choices. Both can provide a known Java version and a known application file layout.
2. With a **Virtual machine**, software presents virtual hardware to the service’s operating system. That operating system is called the guest because it runs on hardware presented by another system.
3. The **Own guest kernel** box is the reason to choose the VM when the service needs a different kernel or when you want a separate guest operating system boundary.
4. With a **Docker container**, Docker starts the Java program in an environment with its own view of selected resources, such as files and process IDs.
5. The **Shared Linux kernel** box is the reason the container does not have to boot an operating system. Two Linux containers on the same Linux Docker host can have different system files and still make requests to the same running kernel.

A VM uses a *hypervisor*: software that provides and manages virtual hardware. The guest kernel sees that hardware and runs the guest’s processes. A physical server can run several VMs, each with its own kernel. The VMs still compete for physical CPU and memory, so separate kernels do not make capacity problems disappear.

A Linux container can have familiar operating system files such as `/etc/os-release`, libraries, and utilities. Those are *userspace*: programs and files used outside the kernel. A container can have Ubuntu userspace on a Linux host that uses a different distribution. That does not make the container boot an Ubuntu kernel. The Java virtual machine, or JVM, is also a userspace program. Despite its name, it executes Java bytecode; it does not provide virtual hardware or boot a guest operating system.

Startup costs depend on what you count. Starting a container from an image already on disk skips the guest boot. The JVM still starts, and the application still has to open its port and initialize anything it needs to serve traffic. Downloading an image on a cold server can add time before any of that begins. Likewise, launching a Java process inside an already running VM does not require another guest boot.

Choose at the boundary you actually need. For a fleet of cooperating Java services, one Linux VM can host several containers and let you deploy each one independently. For a test that needs to boot or change the kernel, use a VM. For workloads you do not trust to share a kernel, an ordinary container on a shared host is not a substitute for a VM boundary.

**Key points**
- A VM virtualizes hardware and boots a guest kernel.
- A Linux container isolates processes but uses the Linux kernel already running.
- Compare application readiness, not just VM boot time and container start time.

## Run the Same Java Service Both Ways

Use a small invoice service so you can see what changes between the two runs. It listens on port `8080` and returns `ready` at `/ready`. In this example, “ready” means only that the HTTP server can answer; a real invoice service might also need a working database before it can accept requests. Save this as `InvoiceApplication.java`.

```java
package com.example.invoices;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public final class InvoiceApplication {

    public static void main(String[] args) throws IOException {
        var address = new InetSocketAddress("0.0.0.0", 8080);
        var server = HttpServer.create(address, 0);
        server.createContext("/ready", exchange -> {
            byte[] response = "ready\n".getBytes(StandardCharsets.UTF_8);
            try (exchange) {
                exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
            }
        });
        server.start();
    }
}
```

```mermaid
flowchart LR
    A["InvoiceApplication.java"] --> J["invoice.jar"]
    J --> V["Java 25 in the VM"]
    J --> I["Java 25 in the image"]
    V --> P["Service on guest port 8080"]
    I --> C["Service on container port 8080"]
```
1. **InvoiceApplication.java** contains the HTTP service. Compile it once with the Java 25 JDK, the development kit that supplies the compiler and packaging tools.
2. The compiler’s output goes into **invoice.jar**, a Java archive that names the class to launch. Both deployment paths use this same file.
3. For **Java 25 in the VM**, copy the archive into a Linux guest with Java 25 installed. Run it there and the service listens at **Service on guest port 8080**.
4. For **Java 25 in the image**, build a Docker image that contains Java 25 and the archive. Start a container from the image and the service listens at **Service on container port 8080**. The two ports have the same number but belong to different network environments.

Run these commands from the directory containing `InvoiceApplication.java`, using a shell with Java 25 on its path. The `--main-class` option tells `java -jar` which class to start.

```bash
javac --release 25 -d classes InvoiceApplication.java
jar --create --file invoice.jar \
  --main-class com.example.invoices.InvoiceApplication \
  -C classes .
```

For the VM comparison, use a running Linux VM with Java 25 installed. Copy `invoice.jar` to the VM, open a shell there, and run the first command. Use a second shell **in the same VM** for `curl`. This avoids making the result depend on your hypervisor’s port forwarding or the guest firewall.

```bash
java -jar invoice.jar
```

```bash
curl --fail --silent --show-error http://127.0.0.1:8080/ready
```

For the container comparison, save this as `Dockerfile` beside `invoice.jar`. A Dockerfile is a build recipe for an image. `FROM` selects an existing image containing Java 25, `COPY` adds the archive, and `ENTRYPOINT` specifies the command to launch. This recipe intentionally leaves Java compilation outside the image build so you can compare the same archive in both environments.

```dockerfile
FROM eclipse-temurin:25-jdk
WORKDIR /app
COPY invoice.jar /app/invoice.jar
ENTRYPOINT ["java", "-jar", "/app/invoice.jar"]
```

Run the following on a machine with Docker and access to the base image. `docker build` uses `.` as the build context, the directory from which it can copy files. `docker run` creates and starts a container from the resulting image. `--detach` leaves it running while returning control to your shell. `--publish` makes host port `8081` forward to container port `8080`. Binding the published port to `127.0.0.1` keeps this exercise on the Docker host’s loopback address rather than intentionally exposing it on every interface.

```bash
docker build --tag invoice-service:local .
docker run --detach --name invoice-demo \
  --publish 127.0.0.1:8081:8080 \
  invoice-service:local

curl --fail --silent --show-error http://127.0.0.1:8081/ready
```

Run `curl` from the Docker host, or from the desktop machine if you are using Docker Desktop locally. If you get a connection error immediately after `docker run`, retry once the application has had time to start. Both successful requests return `ready`. That result proves the service answers over HTTP, not that the two environments use the same kernel or even the same mechanism to reach the port.

The important difference is in the setup you repeat. In the VM version you must provision Java and place the archive in the guest, unless those steps are already part of a VM build recipe. In the Docker version the build recipe packages both into an image. The packaging is repeatable, but the `25-jdk` tag is a name that can be updated to point to a different image. A production build that needs the exact same base should record or pin its digest, a content identifier, and update it deliberately when applying patches.

**Key points**
- The same JAR runs in the VM and in the container.
- Packaging Java in the image removes the dependency on a host-installed JDK.
- The VM test uses the guest’s loopback address; the container test uses a published host port.
- A container being started is not proof that the application is ready.

## Under the Hood

Follow `docker run` for the invoice service on a Linux host using Docker Engine’s normal Linux runtime path. The Docker command-line interface, or CLI, is a client. The Docker daemon, `dockerd`, is a long-running server that receives the client’s request and manages Docker objects such as containers and images. It is usually already running before you enter the command.

```mermaid
sequenceDiagram
    participant C as CLI
    participant D as dockerd
    participant T as containerd
    participant S as shim
    participant R as runc
    participant K as Linux
    C->>D: Create container
    D-->>C: Return container ID
    C->>D: Start container by ID
    D->>T: Create task
    T->>S: Create task
    S->>R: runc create
    R->>K: Set up the container process and its isolation
    R-->>S: Created, with init waiting to start
    S-->>T: Task created
    T-->>D: Task created
    D->>T: Start task
    T->>S: Start task
    S->>R: runc start
    R->>K: Release the container init process
    Note over R,K: The released init process can now execute Java
    R-->>S: Runtime start succeeded
    S-->>T: Task start acknowledged
    T-->>D: Task start acknowledged
    D-->>C: Start succeeded (HTTP 204, no body)
```
1. The **CLI** parses flags such as `--name` and `--publish` and sends the image, command, and settings to **dockerd** in a **Create container** request. The daemon returns the container ID.
2. The **CLI** uses that ID to send a separate **Start container by ID** request. `dockerd` coordinates filesystem and network setup and asks `containerd` to create a *task*, the runtime object for the workload, distinct from its saved container configuration.
3. **containerd** uses a *shim*, a supervising process, to invoke **runc create**. `runc` uses Linux system calls to set up isolation, apply resource settings, and prepare the filesystem view. The container’s initial process waits for the start signal.
4. For **Start task**, the shim invokes **runc start**, releasing the initial process to execute Java. The shim stays around to track the workload after the short-lived `runc` command exits.
5. The task start acknowledgement flows back through `containerd` to `dockerd`. It does not establish that Java has executed successfully, reached `server.start()`, or answered a request.
6. In detached mode, the **CLI** prints the ID it received from create. The ID can appear before start completes; a successful command return means the daemon accepted and completed the start operation, not that the application is ready.

Before this run, `docker build` prepared the image. The image records the command as an argument list and references *layers*, sets of filesystem changes that together supply Java, the supporting files, and the JAR. For a new container, Docker prepares a *root filesystem*, the files the process sees under `/`, from the image’s read-only contents plus a writable layer for that container. The host does not need `/app/invoice.jar` in its own root directory. The container’s `/app/invoice.jar` comes from the filesystem view built for that container.

Linux provides several of those separate views through *namespaces*. A PID namespace changes which process IDs a process sees. The first process in the container’s PID namespace has ID `1` there, even though the host sees it under another ID. A mount namespace gives the workload its own view of which filesystems are attached where. A network namespace gives it its own network interfaces and port space. That is why the example can listen on container port `8080` even if a different process already owns port `8080` on the host.

Linux tracks resource usage separately through *control groups*, or *cgroups*. A cgroup is a kernel grouping of processes used to account for or control resources. A memory limit can cap the memory charged to the workload; a CPU quota can cap the CPU time it can consume over repeated intervals. A PID namespace does not cap memory, and a memory cgroup does not hide other process IDs. Docker uses these mechanisms for different jobs. In the first run you did not request an explicit CPU quota or memory cap.

After setup, the process runs the executable named by `ENTRYPOINT`. The JSON array passes `java`, `-jar`, and `/app/invoice.jar` directly instead of asking a shell to interpret a command string. Java is the initial application process and, with the defaults used here, it is PID `1` in the container. The JVM creates threads as it starts, then runs your `main` method. Linux schedules those threads alongside other workloads; Docker does not create a virtual CPU for each container. When the HTTP server binds port `8080`, Linux handles the socket in the container’s network namespace. The published port provides a path from the host to that socket. An HTTP request does not travel through the Docker CLI, `containerd`, or `runc`.

The VM path starts earlier. First the hypervisor presents virtual hardware and the guest boots its own kernel. The shell inside that guest starts `java -jar invoice.jar`; the guest kernel creates the process, schedules its threads on virtual CPUs, and handles the socket. The physical CPU executes Java’s instructions in both models. The distinction is which kernel services the application’s requests and manages the resources it sees.

On macOS or Windows, Docker Desktop runs Linux containers using a Linux VM. The Linux kernel in that VM plays the role of **Linux** in the diagram. Containers share that kernel, not the macOS or Windows kernel. It is entirely ordinary to have both boundaries at once: a VM supplies Linux, and containers inside it supply the application environments.

### See It Yourself

Leave `invoice-demo` running. Inspect the ID Docker recorded for its initial process and compare it with the ID seen from inside. `/proc` is a virtual filesystem Linux uses to expose process and kernel information. Reading `/proc/1/status` inside the container shows the process that this namespace calls PID `1`.

```bash
docker inspect --format 'engine-visible PID={{.State.Pid}}' invoice-demo
docker exec invoice-demo cat /proc/1/status
docker exec invoice-demo uname -sr
```

Look for `Name:` and `Pid:` in the status file. With the Dockerfile above, you should see Java as PID `1`. On a native Linux Docker host, compare the `uname -sr` result with the same command in a host shell. The release reported inside the container comes from the running Linux kernel, not from the base image. On Docker Desktop, the engine-visible PID and kernel release belong to the Linux VM; there is no reason to expect those values to match your desktop shell.

**Key points**
- Docker prepares a process environment at startup; it does not boot a new kernel for each Linux container.
- Namespaces control what a process sees; cgroups account for and can limit what it consumes.
- Linux runs and schedules the Java process and its threads.
- A detached `docker run` returns before application readiness is guaranteed.

## Plan for Load and Failure

```mermaid
flowchart LR
    L["Traffic rises"] --> M["Memory demand rises"]
    L --> C["CPU demand rises"]
    M --> K["Memory limit can trigger a kill"]
    C --> T["CPU quota can delay work"]
    K --> E["Requests fail"]
    T --> D["Requests slow down"]
```
1. When **Traffic rises**, the invoice service may hold more requests, response buffers, or application data at once. That is the path to **Memory demand rises**.
2. **Traffic rises** can also mean more parsing, business logic, and garbage collection for the JVM. That is the path to **CPU demand rises**.
3. If **Memory demand rises** and Linux cannot keep usage under the configured cap, **Memory limit can trigger a kill**. The kernel can terminate a process in the container to respond to the memory shortage.
4. If **CPU demand rises** beyond the configured quota, **CPU quota can delay work**. The workload can be made to wait for more CPU time even while requests continue to arrive.
5. When **Memory limit can trigger a kill** results in Java being terminated, **Requests fail** because there is no running process to finish them.
6. When **CPU quota can delay work**, **Requests slow down** because runnable work spends more time waiting. Clients with their own deadlines can see failures even if the Java process stays alive.

The wrong production assumption is that packaging the service also budgets its resources. This command is fine for the first local exercise, but it does not give the service its own memory cap or CPU quota. On a shared host, a busy instance can compete with another service for resources. An enclosing limit, such as the memory allocated to a VM that hosts Docker, does not give each application a separate budget.

```bash
# Local demo only: no explicit CPU quota or memory cap.
docker run --detach --name invoice-unbounded \
  --publish 127.0.0.1:8082:8080 \
  invoice-service:local
```

A better starting point for a shared host is to make the resource budget explicit and test it with realistic traffic. This command caps the container at `512m` of memory and requests a CPU budget equivalent to one CPU. It does not reserve a dedicated core. The `-Xmx256m` flag caps the Java heap, the part of memory where Java objects live, below the container limit. Thread stacks, buffers outside the heap, and JVM bookkeeping still need memory. These values illustrate the relationship; they are not production sizing recommendations.

```bash
# Leave room outside the Java heap within the container cap.
docker run --detach --name invoice-budgeted \
  --memory 512m --cpus 1 \
  --env JAVA_TOOL_OPTIONS=-Xmx256m \
  --publish 127.0.0.1:8083:8080 \
  invoice-service:local
```

Watch the workload before deciding whether a cap is appropriate. `docker stats` shows live resource usage for a running container; with `--no-stream` it prints a single snapshot and exits. If the container stops, `docker inspect` lets you check Docker’s recorded state. An exit code alone is not enough to diagnose a memory kill: a process can receive a kill signal for other reasons too. Check the recorded out-of-memory flag and corroborate it with host or platform logs when investigating a real outage.

```bash
docker stats --no-stream invoice-budgeted
docker inspect \
  --format 'status={{.State.Status}} oom={{.State.OOMKilled}} exit={{.State.ExitCode}}' \
  invoice-budgeted
```

Isolation also depends on what you grant the workload. This sample listens on an unprivileged port; it does not need access to host devices or elevated privileges. Do not add `--privileged` because a file is unreadable or a port mapping is wrong. Check ownership or the port configuration first. Before deploying the sample, arrange for the service to run as a non-root user, give it only the data access it needs, and do not give it access to the Docker daemon’s control socket. An application that can control the daemon can ask it to start other containers with permissions you never intended to grant to the application itself.

Finally, distinguish what you replace from what you patch. Updating the image can replace Java and userspace libraries without changing the Linux kernel that runs them. Fixing a kernel vulnerability requires updating the Linux host or guest that supplies the kernel. In a fleet of VMs that run Docker, both patch paths still exist. A fresh application image is not evidence that its host kernel was updated.

**Key points**
- Isolation does not automatically give your workload a CPU or memory budget.
- A JVM heap cap is only one part of a container memory budget.
- Keep privileges narrow and fix the specific permission or network problem.
- Update image contents and the shared kernel through separate patch processes.

## What Containers Are NOT

```mermaid
flowchart LR
    C["Container"] --> V["Not a small VM"]
    C --> D["Not durable storage by default"]
    C --> P["Not an any-platform binary"]
```
1. A **Container** is **Not a small VM**: its processes ask an existing kernel to manage resources, rather than booting an independent guest kernel.
2. A **Container** is **Not durable storage by default**: its writable layer belongs to that container, so replacing the container does not carry those writes forward.
3. A **Container** is **Not an any-platform binary**: a runnable image needs compatible operating system and processor support, including for the JVM shipped inside it.

### Not a Small VM

A Linux container cannot give your service a different kernel release just because you changed the base image. If you are testing a kernel patch, use a VM or a separate machine that actually boots the kernel under test. If you are testing a Java security update, rebuilding with a patched Java base image may be exactly the change you need. Those are two different artifacts and two different checks.

Nor does a container require a guest login, a background service manager, and a Java startup script. The entry point in this example is Java itself. Inspect the application logs with `docker logs invoice-demo`. Use `docker exec` for a targeted observation, such as reading a file inside the running container. Installing a tool interactively may help a debugging session, but it does not update the image you will deploy next.

### Not Durable Storage by Default

Stopping a container and starting that same container again does not discard its writable layer. Removing it does. If an invoice service writes its only copy of an export there and your next deployment replaces the container, the replacement starts from the image, not from the old export file.

You can see the difference with a disposable file. The first `test` succeeds after restarting the same container. The last `test` succeeds because the new container does **not** have that file.

```bash
docker run --detach --name invoice-scratch invoice-service:local
docker exec invoice-scratch sh -c 'printf "draft\n" > /tmp/invoice-export'
docker stop invoice-scratch
docker start invoice-scratch
docker exec invoice-scratch test -f /tmp/invoice-export

docker rm --force invoice-scratch
docker run --detach --name invoice-scratch invoice-service:local
docker exec invoice-scratch test ! -e /tmp/invoice-export
docker rm --force invoice-scratch
```

Decide who owns the data before the first rollout. A volume is storage managed separately from the container’s writable layer; an external database is another place to put records whose lifetime must outlast a deployment. Neither choice is a backup by itself. The immediate rule is simpler: do not make a replaceable container the only home of data you need to keep.

### Not an Any-Platform Binary

Java bytecode can run on different machines with suitable JVMs, but the Java executable in the image is still a native program, built for a particular operating system and processor architecture. A Linux Arm64 JVM is not a Linux x86-64 JVM. An image name can refer to builds for several platforms, but that does not mean the single local image you built contains all of them.

```bash
docker image inspect \
  --format '{{.Os}}/{{.Architecture}}' \
  invoice-service:local
```

Compare the reported platform with your deployment environment. A successful build on an Arm laptop does not show that the resulting image runs natively on an x86-64 server. Build for the deployment platform and test there. Emulation can execute programs built for another processor architecture on supported setups, but testing under emulation is not a substitute for measuring how the service behaves on native deployment hardware.

**Key points**
- Use a VM when the workload needs to boot its own kernel.
- Data in a container’s writable layer survives a restart, not removal.
- Verify the image platform, not just the portability of the JAR.

## Putting It All Together

```mermaid
flowchart TD
    Q["Need a separate kernel boundary?"]
    Q -->|Yes| V["Use a VM"]
    Q -->|No| C["Package the service in a container"]
    V --> T["Test the deployment boundary"]
    C --> T
    T --> R["Check readiness under load"]
```
1. Start with **Need a separate kernel boundary?** Decide whether the service must boot a different kernel or must be kept from sharing a kernel with another workload. Do this before estimating startup time or counting image files.
2. If the answer is **Yes**, **Use a VM**. The VM provides the guest kernel boundary. You can still package the Java application as a container inside that VM.
3. If the answer is **No**, **Package the service in a container**. Put Java and the JAR in the image so the target does not need a separately installed JVM.
4. Both paths lead to **Test the deployment boundary**. In the VM, verify the guest and its network path. In the container, verify the image platform, published port, resource budget, and where durable data goes.
5. Then **Check readiness under load**. Request `/ready` after startup, but also exercise real invoice requests at the traffic level you expect. This demo’s `/ready` proves HTTP reachability, not that the JVM has enough headroom or that the service meets its response-time goals.

For the invoice service, a Linux container is a sensible packaging choice: the team needs a known Java runtime and file layout, not a custom kernel. The production machine can itself be a Linux VM. That gives you two boundaries with different jobs: the VM provides the guest operating system, and the container provides the replaceable application environment inside it.

If this is your first containerized service, rehearse replacement before you judge the deployment by how quickly it starts. Stop and remove the demo, start a new container from the same image, and verify that it answers through the same host port. No manual repair inside the old container should be necessary.

```bash
docker stop invoice-demo
docker rm invoice-demo
docker run --detach --name invoice-demo \
  --publish 127.0.0.1:8081:8080 \
  invoice-service:local

curl --fail --silent --show-error http://127.0.0.1:8081/ready
```

If the first request arrives before the server starts, retry it. If it keeps failing, check `docker logs invoice-demo` and the container’s state instead of assuming the image needs to be rebuilt. When you finish, remove the demo containers you started. Stop the VM’s foreground Java process with `Ctrl+C` in its own shell.

```bash
docker rm --force invoice-demo
# Run this too if you started the two resource-budget examples.
docker rm --force invoice-unbounded invoice-budgeted
```

The deployment question now has a concrete answer. The JDK and application files come from `invoice-service:local`; Java’s system calls go to the Linux kernel running Docker. You know which part to rebuild if the application environment changes, and which part to patch if the kernel changes.

**Key points**
- Choose the kernel boundary first; choose the application packaging second.
- A VM and a container can be parts of the same deployment.
- Verify replacement, reachability, and behavior under load before relying on the deployment.
