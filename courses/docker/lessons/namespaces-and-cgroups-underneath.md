# Namespaces and cgroups Underneath

At month-end, your Java invoice worker misses its processing deadline. It runs in a Docker container on a Linux host with eight CPUs. The host still has idle capacity, yet invoice jobs keep waiting. The application log shows no exception.

You check the worker from inside the container. Java reports its process ID, or PID, as `1`. Docker reports a different PID for the same process. You also find that the worker is configured to use half a CPU. How can one process have two IDs, and how can it run out of CPU time when the host has some to spare?

The two observations come from different parts of Linux. The worker sees a different set of process IDs from the host. Separately, Linux accounts for the worker’s CPU time and can make its threads wait after they spend their allowance. Neither behavior requires the application to know it is running in a container.

Once you separate those mechanisms, the investigation gets easier. You can match the two PIDs, find the worker’s actual resource counters, and distinguish a CPU limit from memory pressure or a failure to create another thread.

**A namespace gives a process a particular view of a Linux resource, while a control group, or cgroup, groups processes so Linux can account for and control their resource use.**

## Two Boundaries, Two Questions

Ask two questions when a container behaves differently from a process started directly on the host: **What can this process see? What resources can it use?** The first question leads to namespaces. The second leads to cgroups. The host here is the Linux system running Docker Engine, not necessarily the machine where you type `docker`.

```mermaid
flowchart LR
    A["Invoice JVM"] --> B["Namespace view"]
    B --> C["PID 1 and container file tree"]
    A --> D["Cgroup membership"]
    D --> E["CPU, memory and task limits"]
```

1. The **Invoice JVM** is one Java Virtual Machine process, with multiple threads, running on the host kernel.
2. Its **Namespace view** determines how Linux presents certain resources to those threads. The JVM does not have to translate host identifiers itself.
3. **PID 1 and container file tree** are two results of different namespace views: a PID namespace gives the process a local ID, and a mount namespace gives it a particular arrangement of mounted filesystems.
4. The same **Invoice JVM** also has **Cgroup membership**. Linux attaches its work and resource charges to a group in a hierarchy.
5. That membership makes **CPU, memory and task limits** apply to the JVM and, normally, the processes it starts. The task limit covers Linux threads as well as processes.

A namespace is specific to a kind of resource. A PID namespace changes which processes you can see and how they are numbered. A mount namespace changes which filesystem mounts you see, not the contents of a file shared with another process. A network namespace gives you a separate view of interfaces, routes, and sockets. Sharing one of these views does not imply sharing the others.

A cgroup hierarchy is a tree. A container normally occupies a group below other groups on the host. A *controller* is the part of the kernel that accounts for or controls a particular resource in that tree. With cgroup v2, the version used in this lesson, controllers expose their settings and counters as files in a common hierarchy. A child group does not escape a parent’s limit. If a parent has a CPU allowance, its children compete within that allowance even when none has a limit of its own.

One name causes confusion: a *cgroup namespace* changes how cgroup paths appear to a process. It does not change the cgroup the process belongs to or turn off any controller. A process can see its cgroup path as `/` inside the container while the host sees it several levels below the root. Both views refer to the same membership.

**Key points**
- Namespaces answer what a process can see; cgroups answer how Linux accounts for and controls its resource use.
- Each namespace type changes a different view, and each cgroup controller handles a different resource.
- A container’s limits are subject to its ancestors’ limits, even when the ancestors are hidden from the container.

## Build a JVM You Can Inspect

You do not need a web server or a database to reproduce the difference. The probe below prints its PID, the processor count visible to the JVM, and its maximum Java heap size. The heap is the memory area where Java objects live. In its default mode, the probe stays alive without intentionally doing work. With `--burn`, two *platform threads*, each backed by an operating-system thread, run a bounded calculation before the probe goes idle again.

```mermaid
flowchart TD
    A["Start InvoiceProbe"] --> B["Print JVM observations"]
    B --> C{"Burn mode requested?"}
    C -->|"No"| E["Wait without spinning"]
    C -->|"Yes"| D["Run two platform threads"]
    D --> E
```

1. **Start InvoiceProbe** launches the JVM and calls the application’s `main` method.
2. **Print JVM observations** records what Java sees before the application starts its two extra workers. These are JVM observations, not readings from the host’s cgroup files.
3. **Burn mode requested?** checks the command-line argument. **No** goes straight to **Wait without spinning**, so you can inspect an idle process.
4. **Yes** goes to **Run two platform threads**. They perform calculations for up to about 20 seconds of elapsed time, giving the CPU controller work to account for.
5. When both threads finish, the JVM reaches **Wait without spinning** as well. Keeping it alive lets you read the counters after the work ends.

Save this as `src/com/example/boundaries/InvoiceProbe.java`:

```java
package com.example.boundaries;

import java.time.Duration;
import java.util.concurrent.CountDownLatch;

public final class InvoiceProbe {
    private InvoiceProbe() {
    }

    public static void main(String[] arguments) throws InterruptedException {
        Runtime runtime = Runtime.getRuntime();
        System.out.printf(
                "pid=%d availableProcessors=%d maxHeapBytes=%d%n",
                ProcessHandle.current().pid(),
                runtime.availableProcessors(),
                runtime.maxMemory());

        if (arguments.length == 1 && "--burn".equals(arguments[0])) {
            burnCpu();
        }

        new CountDownLatch(1).await();
    }

    private static void burnCpu() throws InterruptedException {
        long startedAt = System.nanoTime();
        long durationNanos = Duration.ofSeconds(20).toNanos();

        Thread firstWorker = Thread.ofPlatform().name("invoice-worker-1")
                .start(() -> calculate(startedAt, durationNanos));
        Thread secondWorker = Thread.ofPlatform().name("invoice-worker-2")
                .start(() -> calculate(startedAt, durationNanos));

        firstWorker.join();
        secondWorker.join();
        System.out.println("CPU burst finished");
    }

    private static void calculate(long startedAt, long durationNanos) {
        long checksum = 1;
        while (System.nanoTime() - startedAt < durationNanos) {
            checksum = Long.rotateLeft(checksum, 13) ^ 0x9E3779B97F4A7C15L;
        }
        System.out.printf("%s checksum=%d%n", Thread.currentThread().getName(), checksum);
    }
}
```

Build a Docker *image*, a packaged filesystem with launch defaults, using this `Dockerfile`. The array form of `ENTRYPOINT` starts Java directly rather than starting a shell to interpret a command. With this launch configuration, Java is the first process in the container’s PID namespace.

```Dockerfile
FROM eclipse-temurin:25-jdk
WORKDIR /app
COPY src/ src/
RUN javac -d out src/com/example/boundaries/InvoiceProbe.java
ENTRYPOINT ["java", "-Xmx96m", "-cp", "/app/out", "com.example.boundaries.InvoiceProbe"]
```

Run the lab in Bash on the same native Linux host as a rootful Docker Engine, with cgroup v2 mounted at `/sys/fs/cgroup`. *Rootful* means the daemon runs with host root privileges. If you use Docker Desktop or a remote Docker context, the engine’s Linux `/proc` is not the client machine’s `/proc`. Run the host-side inspection commands on the engine’s Linux host, or use a native Linux lab machine.

```bash
docker info --format 'cgroup={{.CgroupVersion}} driver={{.CgroupDriver}}'
stat -fc %T /sys/fs/cgroup

docker build -t invoice-probe:lesson .
docker run -d --name invoice-probe \
  --cgroupns=private \
  --cpus=0.50 \
  --memory=256m --memory-swap=256m \
  --pids-limit=96 \
  invoice-probe:lesson

docker logs invoice-probe
```

Check that the engine reports cgroup version `2` and that `stat` reports `cgroup2fs` before using the host paths below. `--cpus=0.50` requests a CPU-time ceiling, not a dedicated processor. `--memory=256m` sets the memory ceiling; setting `--memory-swap` to the same value leaves no swap allowance where swap limits are supported. `--pids-limit=96` caps the number of Linux tasks, counting threads. The explicit private cgroup namespace makes the difference between the host and container views easy to see.

`availableProcessors()` returns an integer the JVM uses when making choices such as how many workers to create. It cannot express a quota of half a CPU. `maxMemory()` describes the JVM’s heap ceiling, not the container’s memory ceiling. Keep those values in the startup log, but read the kernel files to find the actual resource policy.

**Key points**
- Use an idle JVM to inspect the boundaries and a bounded CPU burst to observe enforcement.
- The exec form of `ENTRYPOINT` lets Java become PID 1 in this lab.
- JVM startup values describe what Java sees or configures; cgroup files describe what Linux enforces.

## Under the Hood

Follow `docker run` from the command line to the first Java instruction. This is the usual rootful Linux path with Docker’s `runc` runtime. A *runtime* here is the program that turns a container configuration into running Linux processes. The Open Container Initiative, or OCI, specifies the configuration and lifecycle that `runc` implements.

```mermaid
sequenceDiagram
    participant CLI as CLI
    participant D as dockerd
    participant C as containerd
    participant R as runc
    participant K as Linux
    CLI->>D: Create container
    CLI->>D: Start container
    D->>C: Request task creation
    C->>R: Create via runtime shim
    R->>K: Start container setup
    R->>K: Set policy and attach process
    D->>C: Request task start
    C->>R: Start via runtime shim
    R->>K: Release setup process
    K->>K: Execute Java and enforce limits
```

1. The **CLI** asks **dockerd**, the Docker daemon, to **Create container**. Docker records the launch configuration, including the image, entry point, and resource flags. No Java code runs on creation.
2. The **CLI** asks **dockerd** to **Start container**. Docker prepares the container’s filesystem and launch configuration. The latter specifies the executable, arguments, namespaces, mounts, and resource settings.
3. **dockerd** sends **Request task creation** to **containerd**, which manages the lifecycle of the process associated with the container. A container can exist as configuration without a running task.
4. **containerd** uses a *runtime shim*, a helper that stays to supervise the process, to **Create via runtime shim**. The shim invokes **runc** for the OCI create operation. `runc` does not need to stay running for the lifetime of the JVM.
5. **runc** asks **Linux** to **Start container setup**. A setup stage creates or joins the requested namespaces and arranges the mounts and root filesystem. The process that will become Java exists by this stage, but it has not yet executed Java.
6. **runc** works with **Linux** to **Set policy and attach process**. The runtime configures the cgroup limits and places the process in the group before releasing it to run the application. The host’s cgroup driver determines how the group is managed, for example through `systemd` or through the cgroup filesystem.
7. Once creation has completed, **dockerd** sends **Request task start** to **containerd**. Separating create from start lets the runtime finish setup before application code can run.
8. **containerd** uses the shim to **Start via runtime shim**, invoking **runc** for the OCI start operation.
9. **runc** uses **Linux** to **Release setup process**. The waiting process can now call `execve`, the system call that replaces its program with the Java executable without assigning a new PID.
10. **Linux** can now **Execute Java and enforce limits**. Java runs as application code; Linux schedules its threads and applies cgroup policy. Docker is not consulted on each allocation or scheduling decision.

### Why One Process Has Two PIDs

A Linux *task* is a schedulable thread. The kernel represents it with a `task_struct`. For several namespace types, the task reaches its namespace objects through a structure called `nsproxy`. The task’s identity is a separate matter. A kernel `struct pid` can hold a number for the same task at each relevant level of the PID namespace hierarchy. The host can see the task by its outer PID, while Java reports its inner PID. Linux does not create a second JVM.

Linux exposes process information through `procfs`, a virtual filesystem usually mounted at `/proc`. The PID namespace associated with that mount determines which processes it shows. The container’s `/proc/1` describes the same JVM as `/proc/<host-pid>` on the host. PID 1 also has special rules for handling signals and adopting orphaned processes. Starting Java directly avoids depending on a shell wrapper to forward Docker’s stop signal. If your application launches subprocesses, consider separately whether you need an init process to reap them.

Cgroup membership is a different reference. The task is associated with a `css_set`, a kernel structure that groups its cgroup controller memberships. In the ordinary cgroup layout used here, the process and its threads belong to the same group, and newly created children inherit that membership unless something moves them. That is why invoice workers, JVM service threads, and the application’s main thread all contribute to the container’s resource use.

### What Linux Does While Java Runs

The *scheduler* decides which runnable threads get CPU time. A thread is runnable when it is ready to execute, rather than waiting for something like disk or network input. In cgroup v2, `cpu.max` gives the group’s CPU-time allowance and the period over which it applies, in microseconds. With the standard period in this lab, `--cpus=0.50` requests `50000 100000`: 50 milliseconds of CPU time per 100 milliseconds. That allowance is shared across the group’s threads. If two threads run on different CPUs at once, they spend it faster. Once the group runs out, the scheduler can *throttle* it: runnable threads wait for more budget even if a CPU is idle.

The memory controller charges memory to the group. `memory.current` shows charged usage, not just the Java heap or the memory of one process. As charges approach `memory.max`, the kernel tries *reclaim*, which means freeing memory it can recover, such as eligible cached file pages. If it cannot satisfy a charge within the limit, an out-of-memory condition can occur and the kernel may kill a process. Separately, the task controller checks `pids.max` when a process tries to create another task. That check can refuse a new Java platform thread even when the container still has plenty of memory.

These mechanisms start with settings installed before Java launches, but enforcement happens as work arrives. A container can spend hours below every limit and then hit several at once. One file tells you the policy; another tells you whether it affected the workload.

### See It Yourself

Run these commands on the engine host while `invoice-probe` is still running. If host permissions prevent you from reading another process’s namespace links, use `sudo` for the affected host reads rather than widening the container’s privileges. Keep the same Bash session for the next section.

```bash
container_cgroup() {
  local host_pid
  host_pid=$(docker inspect --format '{{.State.Pid}}' "$1") || return 1
  [[ "$host_pid" =~ ^[1-9][0-9]*$ ]] || return 1
  awk '/^0::/ { print "/sys/fs/cgroup" substr($0, 4) }' \
    "/proc/$host_pid/cgroup"
}

host_pid=$(docker inspect --format '{{.State.Pid}}' invoice-probe)
grep -E '^(Pid|NSpid):' "/proc/$host_pid/status"
readlink /proc/self/ns/pid
readlink "/proc/$host_pid/ns/pid"

probe_group=$(container_cgroup invoice-probe)
printf 'Host cgroup: %s\n' "$probe_group"
for control in cpu.max memory.max pids.max; do
  printf '%s: ' "$control"
  cat "$probe_group/$control"
done

docker exec invoice-probe sh -c \
  'cat /proc/1/cgroup; cat /sys/fs/cgroup/cpu.max'
```

`NSpid` lists the IDs from the namespace of the host’s `/proc` mount toward the innermost namespace. In the lab, its final ID should match the JVM’s printed `1`. The two `readlink` calls should show distinct PID namespace identifiers. The host’s `/proc/<host-pid>/cgroup` gives the actual path to inspect from the host. Inside the private cgroup namespace, `/proc/1/cgroup` normally shows `0::/`: the cgroup v2 entry with a path relative to the container’s view. The `cpu.max` value still refers to the same group policy.

`docker exec` starts an additional process in the running container. That is convenient for comparing views here, but it can fail exactly when you most need diagnostics: when the group cannot create more tasks. Prefer the host-side reads during an incident.

**Key points**
- Docker and the OCI runtime set up the process; the kernel applies the policy while Java runs.
- Host and container PIDs can name one process, just as host and container cgroup paths can name one group.
- Read the configured limits and the enforcement counters separately.

## Diagnose Pressure Without Guessing

Resource pressure means demand is colliding with available capacity. Start with a time window in which invoice processing slows. Cgroup counters accumulate over the life of the group, so a nonzero value can describe something that happened hours earlier. Take two readings around the slow window and look at what changed.

```mermaid
flowchart TD
    A["Invoice queue grows"] --> B{"What changed in the slow window?"}
    B -->|"CPU throttling rises"| C["Compare runnable work with quota"]
    B -->|"Memory events rise"| D["Inspect memory charges"]
    B -->|"Task limit hits rise"| E["Inspect thread and process counts"]
    B -->|"No matching change"| F["Inspect ancestors and other waits"]
```

1. **Invoice queue grows** gives you an application symptom and a time window, not a diagnosis.
2. **What changed in the slow window?** asks which kernel counters moved while the symptom was visible. More than one branch can apply.
3. If **CPU throttling rises**, **Compare runnable work with quota**. Check whether the group repeatedly spent its allowance while invoice jobs were waiting.
4. If **Memory events rise**, **Inspect memory charges**. Separate the group’s current usage from evidence of reclaim, a hard-limit hit, or a kill.
5. If **Task limit hits rise**, **Inspect thread and process counts**. Identify which code paths or subprocesses are increasing the task count.
6. With **No matching change**, **Inspect ancestors and other waits**. A parent may be constrained, or the delay may come from a database call, a lock, or something else the local counters do not measure.

### CPU: Measure Throttling, Not Just Usage

Start a second copy in burst mode and watch its `cpu.stat` file. `usage_usec` measures CPU time charged to the group. `nr_periods` counts bandwidth periods reported for the group, `nr_throttled` counts throttled periods, and `throttled_usec` tracks accumulated throttling time. Treat the last value as a counter to compare, not a direct measure of how long a particular invoice waited.

```bash
docker run -d --name invoice-burst \
  --cgroupns=private \
  --cpus=0.50 \
  --memory=256m --memory-swap=256m \
  --pids-limit=96 \
  invoice-probe:lesson --burn

burst_group=$(container_cgroup invoice-burst)
docker stats --no-stream invoice-burst  # Wrong as proof: this is a usage snapshot.

for sample in 1 2 3; do
  date -u '+%FT%TZ'
  awk '/^(usage_usec|nr_periods|nr_throttled|throttled_usec) /' \
    "$burst_group/cpu.stat"  # Right: compare enforcement counters over time.
  sleep 1
done

docker logs invoice-burst
```

Look for `nr_throttled` and `throttled_usec` rising during the burst. If the log already says `CPU burst finished`, you may have sampled the idle phase; repeat with a fresh burst container. On a busy host, the threads might get too little CPU to use up even their configured quota. In that case, flat throttling counters do not mean CPU is plentiful. They mean the group’s own quota is not the explanation the counters support.

Adding threads is a poor first response to repeated throttling. More runnable workers do not buy more CPU time and can spend the allowance earlier in a period. First test whether reducing invoice concurrency lowers queueing without reducing useful throughput. Increase the quota only if the service needs it and its parent group and host have room.

### Memory: Separate Pressure From a Kill

Inspect the memory breakdown and events while the container still exists. This lab intentionally demonstrates CPU pressure, not a memory crash. The commands establish where to collect evidence from a real workload.

```bash
docker inspect --format '{{.State.ExitCode}}' invoice-burst  # Wrong as an OOM diagnosis.

cat "$burst_group/memory.current" "$burst_group/memory.events"
awk '$1 == "anon" || $1 == "file" || $1 == "kernel"' \
  "$burst_group/memory.stat"  # Right: see what kind of memory is charged.
docker inspect --format \
  'status={{.State.Status}} oom={{.State.OOMKilled}} exit={{.State.ExitCode}}' \
  invoice-burst
```

`anon` covers anonymous memory, which includes much of a typical JVM’s heap and other allocations. `file` includes cached file data, and `kernel` accounts for kernel memory. Do not expect these numbers to reconstruct the JVM heap. They describe charges to the group, which can include other processes and memory the JVM cannot report.

In `memory.events`, a rise in `max` means charges encountered the hard limit; it does not by itself mean a process died. If a `memory.high` threshold is configured, a rise in `high` records pressure at that threshold. The kernel can slow tasks and make them reclaim memory there without killing them. A rise in `oom_kill` is evidence that the kernel’s out-of-memory killer killed a process in the group or, with hierarchical `memory.events`, one of its descendants. Correlate it with timestamps, Docker’s state, and host kernel logs to find the triggering limit. The counters alone do not prove it was the container’s own limit rather than pressure higher up.

An exit code of `137` is consistent with `SIGKILL`, the signal that terminates a process without letting it clean up. It does not say who sent the signal or why. A kernel kill need not leave a Java `OutOfMemoryError` or a heap dump. Capture cgroup counters while the container is running: after exit or removal, the group and its files may be gone.

### Tasks: Count Threads as Well as Processes

```bash
cat "$burst_group/pids.current" "$burst_group/pids.max"
cat "$burst_group/pids.events"  # Check whether task creation hit the limit.
```

A container with one visible Java process can have dozens of Linux tasks. The JVM has service threads of its own, and each platform thread the application starts consumes another task. A virtual thread is a Java-managed thread and does not map one-to-one to a Linux task, but the platform threads that execute virtual threads still count. If the `max` counter in `pids.events` rises while thread starts fail, examine unbounded thread creation and subprocess creation before raising the limit. Raising it can trade an immediate refusal for a later memory problem.

**Key points**
- Sample enforcement counters across the same window as the application symptom.
- CPU usage is not CPU throttling, and exit code `137` is not an out-of-memory diagnosis.
- One JVM process can hit a task limit through its threads; inspect from the host if the container cannot start diagnostic commands.

## What Namespace and cgroup Isolation Is NOT

```mermaid
flowchart LR
    A["Linux container isolation"] --> B["Shares the host kernel"]
    A --> C["Accounts beyond the Java heap"]
    A --> D["Caps CPU without reserving it"]
```

1. **Linux container isolation** gives the worker separate views and resource controls, not a separate machine.
2. **Shares the host kernel** means system calls from the JVM still reach the same Linux kernel that serves other containers on that host.
3. **Accounts beyond the Java heap** means the memory controller can charge native memory, other processes, and cached file pages as well as heap pages.
4. **Caps CPU without reserving it** means a quota limits what the group can spend; it does not promise that much CPU will be available when requested.

### A Separate Kernel

A virtual machine runs its own guest kernel. A container on Linux uses the host kernel. Namespace boundaries matter, but they are only part of how you restrict what a container can do. Linux capabilities divide privileged operations into separate permissions, and a system-call filter such as seccomp can block selected calls. Do not relax those controls just to explain a PID or read a cgroup counter. The host already has the evidence needed for this lab.

### A Java Heap Budget

`-Xmx256m` with `--memory=256m` is the wrong starting point: it lets the heap ceiling consume the entire container budget. The JVM also needs memory for thread stacks, class metadata, and generated machine code, and the cgroup can charge memory outside the JVM. The lab’s `-Xmx96m` leaves room within its `256m` limit; that gap is not a production sizing recommendation. Measure total cgroup usage and heap usage under representative work before you set either value.

### A CPU Reservation

Half a CPU of quota is not half a CPU guaranteed to the worker. The worker may get less when other work competes for the same CPUs or when an ancestor is throttled. A CPU affinity rule, which restricts the CPUs a task is eligible to run on, answers a different question again. If you need predictable latency, test with neighboring workloads active rather than treating a container’s quota as a capacity commitment.

**Key points**
- A container uses the host kernel even when it has private namespace views.
- Size the Java heap and the container memory budget separately.
- A CPU quota limits consumption; it does not guarantee service.

## Putting It All Together

When the invoice worker stalls next month, start by identifying the live process, not by changing its limits. Match the PIDs, locate the host cgroup, and collect enough evidence to name the bottleneck. Use the same procedure after a change so you can tell whether you improved the application or merely moved the constraint.

```mermaid
flowchart LR
    A["Find the live host PID"] --> B["Locate its cgroup"]
    B --> C["Sample during the slowdown"]
    C --> D["Check parent limits"]
    D --> E["Change one setting or behavior"]
    E --> F["Measure the next run"]
```

1. **Find the live host PID** with Docker and confirm that it is the current JVM, especially after a restart.
2. **Locate its cgroup** using the host’s `/proc` so you can read the group without relying on Docker to start another process inside it.
3. **Sample during the slowdown** and compare counter changes with invoice throughput and queueing over that same period.
4. **Check parent limits** because the group may sit under a shared budget. A setting of `max` in the child means there is no limit at that level, not that ancestors impose none.
5. **Change one setting or behavior** based on what you saw. For example, reduce worker concurrency if throttling increased and more workers just spent the same budget sooner.
6. **Measure the next run** at comparable load. A lower throttling count is useful only if the worker still does enough work and the invoice queue improves.

On the lab host, walk upward from the container’s cgroup to see which parents define limits. Some control files may be absent at a level, including at the root.

```bash
parent_group=$(dirname "$burst_group")
while [[ "$parent_group" == /sys/fs/cgroup || "$parent_group" == /sys/fs/cgroup/* ]]; do
  printf '\n%s\n' "$parent_group"
  for control in cpu.max memory.max pids.max; do
    if [[ -r "$parent_group/$control" ]]; then
      printf '%s: ' "$control"
      cat "$parent_group/$control"
    fi
  done
  [[ "$parent_group" == /sys/fs/cgroup ]] && break
  parent_group=$(dirname "$parent_group")
done
```

A finite parent value tells you where to sample next; it does not prove the parent was saturated. Read the parent’s counters over the same window as the child’s. The parent includes work beyond your container when it has other descendants, so use those readings to test for shared pressure, not to assign all of the usage to Java.

Once you have finished the lab, stop and remove both containers:

```bash
docker stop invoice-burst invoice-probe
docker rm invoice-burst invoice-probe
```

The useful incident conclusion is not “Docker was slow.” It is something you can test: “Invoice jobs backed up while their cgroup repeatedly exhausted its CPU allowance. With fewer simultaneous workers, queueing fell at the same invoice rate.” The namespace tells you which process you are looking at. The cgroup tells you what constraint it encountered. The application measurement tells you whether the change helped.

**Key points**
- Map the live process to its host cgroup before collecting evidence.
- Check both the container and its ancestors during the same slow window.
- Make one targeted change and verify it against application results as well as kernel counters.
