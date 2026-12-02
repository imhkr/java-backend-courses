# The JIT Compiler

You deploy a Java 25 checkout service. Existing instances handle fee quotes comfortably, but the first burst of traffic to a new instance runs slower. The instance is already accepting requests, and the fee calculation does not call a database. What is it still getting ready to do?

Then a partner promotion changes the traffic mix. The service had been applying its standard fee on almost every request. Now it regularly applies a second fee rule through the same Java method. You see another latency change, this time on instances that have been running for hours.

The deployed files did not change. They still contain the same *bytecode*: instructions that `javac` produces for the Java Virtual Machine. What can change inside each process is how those instructions run. On HotSpot, the JVM implementation used in this lesson, a method can start in an *interpreter*, which executes bytecode instructions, and later run as instructions the CPU executes directly.

Once you can tell those execution paths apart, you can ask a better question than “Is Java warmed up?” You can ask which code HotSpot compiled, what behavior it observed before compiling it, and whether your current traffic still matches that behavior.

**A just-in-time (JIT) compiler turns JVM bytecode into native machine code while the application runs, using execution data to decide what to compile and how to optimize it.**

## Why HotSpot Waits

Compiling a method costs CPU time and memory. If your checkout service runs a setup method once and a quote method millions of times, spending the same optimization effort on both is a poor trade. HotSpot looks for *hot code*: code that executes often enough to justify compilation. Hot does not mean slow. A tiny method called on every request can be hot; a slow method called once can stay interpreted.

Waiting also gives HotSpot information that source code does not. A parameter declared as `FeeRule` permits any implementation of that interface. If one concrete class supplies almost every receiver—the object on which the method is called—HotSpot may be able to optimize for that class. It must still produce correct results when a different class arrives.

```mermaid
flowchart TD
    A["Interpret a method"] --> B["Collect execution data"]
    B -->|Keep observing| C["Keep the current entry"]
    B -->|Compile| D["Queue a compilation"]
    D --> E["Publish a compiled entry"]
    E --> F["Run native code on eligible calls"]
```
1. **Interpret a method:** On this path, the caller first enters the interpreter, so the method can run without waiting for native code.
2. **Collect execution data:** HotSpot records how often execution reaches selected locations and what happens at those locations.
3. **Keep the current entry:** On the **Keep observing** branch, future calls can continue using the current entry; there is no requirement to compile every method.
4. **Queue a compilation:** On the **Compile** branch, HotSpot requests compilation without normally making the application thread wait for the result.
5. **Publish a compiled entry:** Once the native code is ready, HotSpot makes it available as a way to enter the method.
6. **Run native code on eligible calls:** A later call can take the new entry and execute the machine instructions on the calling thread.

HotSpot calls its strategy *tiered compilation* because it has several execution levels with different costs. Level 0 is interpretation. The C1 compiler produces levels 1 through 3: level 1 does not collect a profile, level 2 collects limited profiling information, and level 3 collects fuller profiles. A *profile* is a summary of observations such as receiver types or the relative frequency of branches. C2 produces level 4 code and can spend more compilation time optimizing a hot path.

A method can move from the interpreter to profiled C1 code and then to C2. It need not visit every level, and some methods never reach C2. There is no single invocation count you can use to predict the transition: loop activity, the available profile, and work waiting for the compiler all matter. Even in two processes running identical bytecode, different requests can lead to different compilation histories.

This trade matters to the service owner. A fresh instance may be doing useful work and collecting data at the same time. A long-lived instance may encounter a route or request mix it has barely seen before. Neither condition is captured by the amount of time the process has been alive.

**Key points**
- Hot means frequently executed, not necessarily slow.
- HotSpot trades compilation time and native-code memory for lower execution cost on hot paths.
- Tiers describe execution modes, not a fixed sequence every method follows.

## A Call Site You Can Change

To see what traffic teaches the compiler, make two runs through the same fee calculation. The first uses only `StandardFee`. The second alternates `StandardFee` and `PartnerFee`. Both implementations exist before the first run starts, so the intended change is which object crosses the call site, not when the second class is first loaded.

A *call site* is a particular instruction that invokes a method. Here it is the call to `rule.fee(...)` inside `quote`, not every call to `FeeRule.fee` in the process. The interface lets the caller pass either implementation. The profile at this site can initially describe one receiver class even though the interface has two loaded implementations.

```mermaid
flowchart TD
    A["Standard run"] --> B["StandardFee only"]
    B --> E["quote"]
    C["Mixed run"] --> D["Alternating fee rules"]
    D --> E
    E --> F["FeeRule.fee with FeeInput"]
    F --> G["Checksum"]
```
1. **Standard run:** The first loop represents ordinary checkout traffic and selects **StandardFee only** on every iteration.
2. **StandardFee only:** Each iteration passes the standard rule to **quote**, so the call site there sees one receiver class.
3. **Mixed run:** The second loop represents a promotion and selects **Alternating fee rules** rather than running each rule in a separate loop.
4. **Alternating fee rules:** Both rules go to the same **quote** method, so both receiver classes reach the same bytecode call site.
5. **quote:** The method wraps the subtotal in a `FeeInput` and invokes **FeeRule.fee with FeeInput**. The selected object determines which fee method runs.
6. **FeeRule.fee with FeeInput:** The rule computes an integer fee in cents. The caller adds that fee to the **Checksum**, which the program prints after each run.

Save this class as `src/main/java/com/example/jit/FeeWorkload.java`. The standard rule charges 2% and the partner rule charges 1%; both truncate fractional cents. The small wrapper record gives the compiler a second opportunity to optimize: it may be able to compute the fee without constructing a heap object for every input.

```java
package com.example.jit;

public final class FeeWorkload {
    private static final int QUOTES_PER_RUN = 2_000_000;

    public static void main(String[] args) {
        FeeRule standard = new StandardFee();
        FeeRule partner = new PartnerFee();

        long standardTotal = runQuotes(standard, standard, QUOTES_PER_RUN);
        System.out.println("standard checksum: " + standardTotal);

        long mixedTotal = runQuotes(standard, partner, QUOTES_PER_RUN);
        System.out.println("mixed checksum: " + mixedTotal);
    }

    private static long runQuotes(FeeRule first, FeeRule second, int count) {
        long total = 0;
        for (int index = 0; index < count; index++) {
            FeeRule rule = (index & 1) == 0 ? first : second;
            int subtotalCents = 1_000 + (index & 1_023);
            total += quote(rule, subtotalCents);
        }
        return total;
    }

    public static int quote(FeeRule rule, int subtotalCents) {
        return rule.fee(new FeeInput(subtotalCents));
    }

    public interface FeeRule {
        int fee(FeeInput input);
    }

    public record FeeInput(int subtotalCents) {}

    public static final class StandardFee implements FeeRule {
        @Override
        public int fee(FeeInput input) {
            return input.subtotalCents() / 50;
        }
    }

    public static final class PartnerFee implements FeeRule {
        @Override
        public int fee(FeeInput input) {
            return input.subtotalCents() / 100;
        }
    }
}
```

```bash
javac -d out src/main/java/com/example/jit/FeeWorkload.java
java -cp out com.example.jit.FeeWorkload
```

The subtotals cycle from 1,000 through 2,023 cents. The program prints the sum of the results, rather than throwing each fee away. That gives you a correctness check without adding a print operation to each iteration. It does not make this a benchmark: there is no timing protocol, and the first run deliberately changes the process that executes the second.

The number of iterations gives HotSpot work to observe; it is not a compilation threshold. In one process, the first run might already exercise a specialized compiled version by the time the mix changes. In another, the compiler may still be catching up. The important part of the experiment is that you can identify the call site and control what reaches it.

**Key points**
- Receiver profiles describe particular call sites, not an interface as a whole.
- Keep the call site fixed when you want to study the effect of changing traffic.
- A printed checksum checks useful work; it does not establish a performance result.

## Under the Hood

### From the class file to a compilation request

`javac` emits an `invokeinterface` instruction for `rule.fee(...)` in `quote`. The class file identifies the interface method, not the one concrete implementation that all future invocations will use. Resolving the interface method reference and selecting a concrete target are separate jobs: during execution, the actual receiver determines which implementation must run.

When HotSpot starts, it initializes compiler infrastructure and reserves space for the `CodeCache`, the JVM's store for generated executable code and associated data. It does not compile the whole application at startup. As classes load, HotSpot has a `Method` metadata object for each defined method. A method can run without compiled code or a detailed profile.

HotSpot uses invocation counts and *backedge* counts as signals for compilation. A backedge is a branch back to an earlier bytecode position, such as the branch that repeats the body of `runQuotes`. `MethodCounters` holds method counters, and HotSpot allocates `MethodData` when it needs profiling data. `MethodData` can hold observations associated with specific bytecode positions: for example, receiver-class counts at `invokeinterface`, or taken and not-taken counts at a conditional branch.

HotSpot’s `CompilationPolicy` uses execution signals to decide whether to request compilation and at what level. `CompileBroker` coordinates the request as a `CompileTask`. The following is one normal-entry compilation, such as a C2 compile after earlier executions have populated the profile. The *normal entry* is where a new call begins, as opposed to an entry into a loop already in progress.

```mermaid
sequenceDiagram
    participant App as Quote thread
    participant VM as HotSpot
    participant Q as CompileQueue
    participant T as CompilerThread
    participant C as CodeCache
    App->>VM: Enter quote
    VM->>VM: Record counts and types
    VM->>Q: Enqueue a CompileTask
    T->>Q: Take a pending task
    Q-->>T: Return task
    T->>T: Compile quote
    T->>C: Store an nmethod
    T->>VM: Publish compiled entry
    App->>VM: Call quote again
    VM-->>App: Return fee from native code
```
1. **Quote thread** enters `quote`. **HotSpot** executes the current version on that same application thread.
2. **HotSpot** records counts and receiver types when executing code that collects those data. Earlier calls contribute to the profile too.
3. **HotSpot** requests compilation through `CompileBroker`, which queues a `CompileTask` in **CompileQueue**. The quote thread can continue doing application work.
4. A **CompilerThread** takes a pending task from **CompileQueue**. It need not take the task at the moment it was submitted.
5. **CompileQueue** supplies the task, which identifies the method and requested compilation level.
6. **CompilerThread** compiles `quote`, using its bytecode and available profile data to generate machine instructions.
7. **CompilerThread** installs the resulting `nmethod`, HotSpot's representation of a compiled Java method, in **CodeCache**.
8. **CompilerThread** publishes the compiled entry so **HotSpot** can route eligible future calls to the installed code.
9. **Quote thread** calls `quote` again. This invocation can take the compiled entry rather than the earlier execution path.
10. **HotSpot** returns the fee from native code running on **Quote thread**. Neither **CompilerThread** nor **CodeCache** executes the fee calculation on its behalf.

The `nmethod` contains more than instructions. It carries metadata that lets HotSpot find object references at positions where the runtime needs to inspect the frame, and describe the Java state represented by optimized code. That state matters because a compiled machine frame need not correspond to exactly one Java method call.

### What C2 can do with one common receiver

C2, implemented by `C2Compiler`, represents the operations and their dependencies as a graph. If the profile at the interface call shows one common receiver class, C2 may generate a *guard*, a check that the receiver matches the type it optimized for. On the matching path, it can *inline* `StandardFee.fee`: put the operations of the fee method directly into the compiled caller.

Inlining saves a call, but the bigger benefit is what becomes visible afterward. C2 can now see the construction of `FeeInput` and the use of its field in the same compilation. *Escape analysis* asks whether the object must be available outside the region the compiler can analyze. If it does not, *scalar replacement* can represent the object through its individual values. The matching path can divide the subtotal by 50 without allocating a `FeeInput` on the heap. The bytecode still contains `new`, and another execution path can still allocate.

Which method gets these optimizations is not always obvious from the source. `quote` might have its own compiled entry, be inlined into a compiled `runQuotes`, or both. To find the optimization that matters for this workload, inspect the caller as well as `quote`.

### What happens when execution changes

When `PartnerFee` reaches a guard that expects `StandardFee`, the JVM must preserve Java's interface dispatch semantics. One possible compilation has a fallback that performs the ordinary call. Another uses an *uncommon trap*: the mismatch transfers control to HotSpot's `Deoptimization` machinery instead of executing a fallback in that compiled version.

*Deoptimization* converts optimized execution back into a form the JVM can continue without relying on the failed assumption. HotSpot uses metadata in the `nmethod` to reconstruct the relevant interpreter frames, including their bytecode positions, local variables, and intermediate values. One native frame can expand into multiple Java frames if methods were inlined. If the resumed code needs an object that had been replaced by scalars, HotSpot can materialize it. Execution can continue at the appropriate bytecode position rather than rerunning the request from the beginning.

HotSpot may recompile after collecting more information. It might inline both targets behind checks or use ordinary interface dispatch. A mixed site does not guarantee a trap, and a trap does not guarantee recompilation. The reliable rule is that an optimization based on an observation must remain correct when that observation stops holding.

A running loop has another way to change execution mode. `runQuotes` has many backedges but only two invocations in this example. HotSpot can compile an entry for a particular loop position and transfer a running invocation into it, carrying along values such as `index` and `total`. This is *on-stack replacement*, or OSR. It matters for long loops because waiting for the next invocation would do nothing for a loop that is still running in the first one. An OSR entry is distinct from the method's normal entry.

### See It Yourself

Read the bytecode first, then capture compilation and inlining decisions from a fresh HotSpot process:

```bash
javap -classpath out -c -p com.example.jit.FeeWorkload

java -XX:+UnlockDiagnosticVMOptions -XX:+PrintCompilation -XX:+PrintInlining \
  -cp out com.example.jit.FeeWorkload > jit.log 2>&1

grep -F 'FeeWorkload' jit.log
```

In the `javap` listing, find `quote` and look for `invokeinterface`. In `jit.log`, look for `quote` and `runQuotes`, then read the surrounding lines for the inlining decisions. Compilation levels 3 and 4 indicate profiled C1 code and C2 code respectively. A `%` on a compilation line marks OSR; an `@` followed by a number on that line identifies the bytecode position. If a version is marked `made not entrant`, new calls no longer enter that version; replacement by a higher tier can also cause this message, so it does not by itself prove a failed guard.

**Key points**
- Application threads collect execution signals; compiler threads normally produce and install native code separately.
- Inlining exposes operations to other optimizations, including scalar replacement.
- OSR enters compiled code during an active loop; deoptimization reconstructs Java state when optimized execution cannot continue.

## Measure the Process You Actually Run

A cold request, a steady stream of standard quotes, and the first mixed burst after that stream are three different experiments. Before choosing a timer, decide which experiment answers your question. A steady-state measurement deliberately excludes some of the costs you need to see when investigating a rollout.

```mermaid
flowchart TD
    A["Which cost matters?"] -->|Startup| B["Start a fresh JVM"]
    B --> C["Time the first useful response"]
    A -->|Steady execution| D["Start a benchmark JVM"]
    D --> E["Warm up and measure one mix"]
    A -->|Traffic change| F["Warm up on the old mix"]
    F --> G["Switch mix and track slow requests"]
```
1. **Which cost matters?** Pick a branch based on the user-visible problem; combining all three can hide the one you need to explain.
2. **Start a fresh JVM:** Take the **Startup** branch when a newly launched instance is the problem. Each trial starts without the previous process's compiled code and profiles.
3. **Time the first useful response:** Define both ends of the measurement. For example, measure from process launch to the first successful quote, not just from the start to the end of fee arithmetic.
4. **Start a benchmark JVM:** Take the **Steady execution** branch when you want to compare repeatedly executed fee calculations in isolation.
5. **Warm up and measure one mix:** Exercise the chosen receiver distribution before recording measurements, then keep it unchanged for that trial.
6. **Warm up on the old mix:** Take the **Traffic change** branch when a running service slows down after its inputs change. Preserve that process so the experiment preserves its execution history.
7. **Switch mix and track slow requests:** Change the receiver distribution while the process keeps running. Track the slower requests separately; an average over the entire test can hide the transition.

### Wrong: a stopwatch around one call

This measures an elapsed interval in a fresh process. It does not estimate the repeated cost of `quote`, and it never exercises a partner quote. A single result can include first-use costs and scheduling noise, while the method may not execute enough to be compiled at all.

```java
package com.example.jit;

public final class ColdQuoteTimer {
    public static void main(String[] args) {
        FeeWorkload.FeeRule rule = new FeeWorkload.StandardFee();

        long started = System.nanoTime();
        int fee = FeeWorkload.quote(rule, 1_999); // One cold call is not steady state.
        long elapsed = System.nanoTime() - started;

        System.out.printf("fee=%d cents, elapsed=%d ns%n", fee, elapsed);
    }
}
```

### Right: isolate each steady receiver mix

Use JMH, the Java Microbenchmark Harness, to run repeated measurements in separate JVM processes called *forks*. A *warmup iteration* exercises the code without contributing to the reported measurement. This benchmark compares a standard-only mix with an alternating mix. Its returned fee is consumed by the harness, so the calculation does not become an unused result that the compiler can simply discard.

Save the class as `src/main/java/com/example/jit/FeeBenchmark.java` alongside `FeeWorkload.java`. The benchmark itself names only normal Java and JMH types; JMH generates the code that calls it at build time.

```java
package com.example.jit;

import java.util.concurrent.TimeUnit;
import org.openjdk.jmh.annotations.Benchmark;
import org.openjdk.jmh.annotations.BenchmarkMode;
import org.openjdk.jmh.annotations.Fork;
import org.openjdk.jmh.annotations.Measurement;
import org.openjdk.jmh.annotations.Mode;
import org.openjdk.jmh.annotations.OutputTimeUnit;
import org.openjdk.jmh.annotations.Param;
import org.openjdk.jmh.annotations.Scope;
import org.openjdk.jmh.annotations.Setup;
import org.openjdk.jmh.annotations.State;
import org.openjdk.jmh.annotations.Warmup;

@State(Scope.Thread)
@BenchmarkMode(Mode.AverageTime)
@OutputTimeUnit(TimeUnit.NANOSECONDS)
@Fork(2)
@Warmup(iterations = 3, time = 1, timeUnit = TimeUnit.SECONDS)
@Measurement(iterations = 5, time = 1, timeUnit = TimeUnit.SECONDS)
public class FeeBenchmark {
    @Param({"standard", "mixed"})
    public String mix;

    private FeeWorkload.FeeRule first;
    private FeeWorkload.FeeRule second;
    private int cursor;

    @Setup
    public void setUp() {
        first = new FeeWorkload.StandardFee();
        second = "mixed".equals(mix) ? new FeeWorkload.PartnerFee() : first;
    }

    @Benchmark
    public int quote() {
        int index = cursor++;
        FeeWorkload.FeeRule rule = (index & 1) == 0 ? first : second;
        return FeeWorkload.quote(rule, 1_000 + (index & 1_023)); // JMH consumes the fee.
    }
}
```

Use this `pom.xml` with Maven running on Java 25. It declares the JMH annotation processor explicitly so the build generates the benchmark harness.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>jit-lab</artifactId>
    <version>1.0.0</version>
    <properties>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
        <maven.compiler.release>25</maven.compiler.release>
        <jmh.version>1.37</jmh.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.openjdk.jmh</groupId>
            <artifactId>jmh-core</artifactId>
            <version>${jmh.version}</version>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.1</version>
                <configuration>
                    <annotationProcessorPaths>
                        <path>
                            <groupId>org.openjdk.jmh</groupId>
                            <artifactId>jmh-generator-annprocess</artifactId>
                            <version>${jmh.version}</version>
                        </path>
                    </annotationProcessorPaths>
                </configuration>
            </plugin>
        </plugins>
    </build>
</project>
```

```bash
mvn -q compile dependency:copy-dependencies
java -cp 'target/classes:target/dependency/*' org.openjdk.jmh.Main 'FeeBenchmark.quote'
```

The result includes subtotal generation and rule selection. That is acceptable for comparing these two complete benchmark paths; it is not a measurement of the interface instruction by itself. Nor does the difference isolate JIT behavior, because the selected fee methods also do different arithmetic. Check whether measurements stabilize before interpreting a difference. The configured warmup is a starting point, not proof that compilation has settled.

### Why a production burst can look different

Compiler threads use CPU on the same machine as request handlers. Under a limited CPU budget, a new instance can have more compilation work and less CPU time available for serving requests just as traffic arrives. A backlog in compilation can delay the benefits of optimized code. Separately, a code cache under pressure can constrain new compilation even if the Java heap has plenty of room.

Neither condition implies that you should change compiler flags. First check how traffic reached the process and whether CPU was available. A realistic first-burst load test can expose a problem that disappears in a warmed benchmark. Conversely, a slow burst with no corresponding change in compilation activity may point to request queues or CPU throttling instead.

**Key points**
- Separate first-response cost, steady execution cost, and transition cost.
- Warm up and measure with the receiver distribution your experiment claims to represent.
- A microbenchmark compares isolated paths; a load test shows how compilation competes with request work.

## What the JIT Compiler Is NOT

```mermaid
flowchart TD
    A["What changed?"] -->|Build artifact| B["Inspect the class file"]
    A -->|Expected allocation| C["Measure actual allocation"]
    A -->|Time spent waiting| D["Measure the wait"]
```
1. **What changed?** Identify whether you are asking about the artifact you built, how it executes, or time spent outside the calculation.
2. **Inspect the class file:** On the **Build artifact** branch, inspect bytecode with `javap`. JIT compilation does not rewrite the class file on disk.
3. **Measure actual allocation:** On the **Expected allocation** branch, distinguish the object creation written in Java from the heap allocation performed by the executing code.
4. **Measure the wait:** On the **Time spent waiting** branch, look at the dependency or queue that makes the request wait. A faster method body does not shorten that wait directly.

### Not the compiler you run at build time

`javac` translates source into class files before the application starts. Two instances using those same files can run different native versions because their profiles differ. If `javap` reports `invokeinterface`, that tells you which instruction HotSpot starts from. It does not tell you whether a particular compiled version still makes an interface call.

### Not an allocation contract

`new FeeInput(...)` describes the object the Java program requires, not a guarantee that every execution reserves heap space for it. The inverse is also true: a record, a `final` class, or a short method does not guarantee that allocation disappears. If the input escapes into a collection or into code the compiler cannot analyze, C2 may need the object. Before replacing a clear value object with a reusable mutable holder, measure whether this path allocates enough to matter.

### Not a cure for waiting

A quote that spends most of its time waiting for a remote price service is not primarily a compilation problem. The relevant observations are how long it waits and how many requests get stuck waiting together. Optimize CPU work when it is a meaningful part of the request or consumes enough capacity to create a queue; otherwise, investigate the dependency first.

**Key points**
- Bytecode tells you what a method means, not the native instructions used in a particular process.
- Allocation removal is an optimization, not an API promise.
- Time spent waiting needs a different diagnosis from time spent executing.

## Putting It All Together

Return to the checkout rollout. Split latency by instance age first. Then mark when partner traffic starts and look for a change among instances that were already serving requests. Track the slow end of the distribution as well as the average: the *99th percentile*, or p99, is the latency at or below which roughly 99% of requests finish. A short transition may affect slow requests without moving a long-window average much.

```mermaid
flowchart TD
    A["Slow quote requests"] --> B["Split by age and traffic mix"]
    B --> C["Capture the same time window"]
    C --> D["Compare causes"]
    D --> E["Change one condition"]
    E --> F["Verify under representative load"]
```
1. **Slow quote requests:** Identify the route and time range that users experience as slow, rather than beginning with compiler output.
2. **Split by age and traffic mix:** Separate new instances from established ones, and standard-only periods from mixed periods. The groups test different hypotheses.
3. **Capture the same time window:** Collect JVM observations and service metrics for the interval in which requests slow down. They need to describe the same process and period.
4. **Compare causes:** Check for compilation activity and deoptimization, but also check CPU throttling and request queues. Temporal correlation narrows the investigation; it does not establish the cause.
5. **Change one condition:** For example, compare fresh instances that receive a small, safe sample of representative traffic before full traffic with fresh instances that do not. Keep the request mix and CPU budget fixed.
6. **Verify under representative load:** Check that the change improves the affected latency distribution without shifting the cost to startup, consuming too much CPU, or changing quote results.

On a running HotSpot service, take a short Java Flight Recorder capture. Java Flight Recorder, or JFR, records timestamped JVM events. `Compiler.queue` and `Compiler.codecache` are point-in-time snapshots, so take them during the slowdown if possible. Replace `12345` with the service process ID and run the commands where `jcmd` can attach to that process.

```bash
jcmd -l
PID=12345
jcmd "$PID" JFR.start name=jit-check settings=profile duration=60s \
  filename=/tmp/jit-check.jfr 'jdk.Compilation#enabled=true' \
  'jdk.Compilation#threshold=10ms' 'jdk.Deoptimization#enabled=true'
jcmd "$PID" Compiler.queue
jcmd "$PID" Compiler.codecache
```

After the recording finishes, inspect the two event types. The 10-millisecond threshold filters out shorter compilations; the capture is not a complete compilation log.

```bash
jfr print --events jdk.Compilation,jdk.Deoptimization /tmp/jit-check.jfr
```

If first-burst latency improves when you spread traffic to new instances more gradually, you may not need to change the fee code at all. If the long-lived process slows only when the receiver mix changes, reproduce that transition in one process and inspect the hot caller before redesigning the interface. If the queue and recording do not support a compiler explanation and the host is throttling CPU, fix the capacity problem rather than setting a compilation flag.

The useful mental model is not “Java gets fast after a while.” It is that a JVM process learns about the code it actually executes, spends resources optimizing selected paths, and can change those paths while staying correct. Design your experiment around what the process saw before the slowdown as well as what it sees during it.

**Key points**
- Compare new and established instances before blaming the same mechanism for both.
- Correlate JVM events with request latency, CPU, and the actual traffic mix.
- Prefer a measured workload or rollout change to compiler tuning without evidence.
