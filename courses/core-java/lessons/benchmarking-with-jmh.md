# Benchmarking with JMH

A checkout service adds the prices of the items in each cart. The prices are already in an array of integer cents. You want to know whether replacing a stream with a plain loop would make totaling carts cheaper, so you time one call to each implementation with `System.nanoTime()`.

The result changes when you reverse the order. The first call can pay for loading classes and linking code that the second call reuses. Neither call tells you much about the code a busy JVM will run after it has observed the same operation many times and compiled it to machine code.

You try repeating both calls in a loop. That introduces a different problem: if nothing uses the returned total, the compiler may remove work that cannot affect the program. More repetitions make the number look steadier without making it more meaningful.

Instead, you build an experiment that gives each implementation the same input, runs each in fresh JVM processes, and makes the result observable. You compare small and large carts separately. You can now answer a narrower, useful question: how much does one cart total cost when the prices are already in memory?

**The Java Microbenchmark Harness (JMH) is a tool that generates and runs controlled measurements of small operations in JVM programs.**

## Start With One Measurable Question

A *microbenchmark* measures a small operation in isolation. Here, one operation is totaling every line in one prebuilt cart. It starts with an `int[]` and ends with a `long` sum. Reading a request, looking up prices, and allocating the input array are deliberately outside the boundary. If you want to compare how two implementations build the cart as well as total it, you need a different boundary.

```mermaid
flowchart TD
    A["Checkout decision"] --> B["One cart total"]
    B --> C["16-line and 1,024-line inputs"]
    C --> D["Time per cart for each input"]
    D --> E["Check the change in checkout"]
```

1. Start with the **Checkout decision**: is replacing the stream worth changing production code?
2. Isolate **One cart total** so both implementations receive the same kind of array and return the same kind of result.
3. Run **16-line and 1,024-line inputs** separately. These are example sizes, not claims about the service’s traffic. In your system, pick sizes from actual cart counts.
4. Compare **Time per cart for each input**. Averaging both sizes together could hide a difference that only appears for small carts.
5. **Check the change in checkout** if the isolated difference is worth pursuing. The service still has to spend enough time totaling carts for the change to matter.

Use `Mode.AverageTime` for this question. It reports time per operation; with nanosecond output, `ns/op` means nanoseconds per **cart**, not per line. The same benchmark can run in `Mode.Throughput`, which reports completed operations per unit of time. Throughput with several workers answers a different question: how much total work can those workers finish while competing for the same CPU and memory resources?

Choose how much of the JVM’s history to keep. A *fork* is a fresh JVM process for a benchmark configuration. A *trial* is the execution of that configuration in one process. An *iteration* is one interval in that trial. *Warmup iterations* exercise the code without contributing to the score, giving the JVM time to observe and compile hot paths. *Measurement iterations* contribute to the score. Three warmup iterations are a starting configuration, not proof that execution has stabilized.

Write down what would change your mind before running the benchmark. If the loop only wins for carts your service rarely sees, or if profiling shows that totaling is a negligible part of checkout, keeping the stream can be the better decision.

**Key points**
- Define one operation and state what it excludes before choosing the measurement mode.
- Compare the implementations at each input size, not just in a combined average.
- Warmup and fresh JVM processes control different sources of variation.

## Build and Run the Cart Benchmark

Keep the application code separate from the benchmark. `CartTotals` is the code checkout could call. `CartTotalsBenchmark` prepares the input and exposes the two operations to JMH. Maven builds an executable JAR that contains the benchmark, the generated harness, and its runtime dependencies.

```mermaid
flowchart TD
    A["CartTotals"] --> C["Maven build"]
    B["CartTotalsBenchmark"] --> C
    C --> D["Executable benchmarks.jar"]
    D --> E["JMH launcher"]
    E --> F["Forked JVM"]
```

1. **CartTotals** contributes the two implementations to the **Maven build**. Neither depends on JMH.
2. **CartTotalsBenchmark** contributes the experiment. The **Maven build** processes its annotations while compiling the Java sources.
3. The **Maven build** packages the application classes, benchmark classes, generated code, metadata, and dependencies into **Executable benchmarks.jar**.
4. Running **Executable benchmarks.jar** starts the **JMH launcher**, which selects benchmarks that match the command-line filter.
5. The **JMH launcher** starts a **Forked JVM** for each trial in this configuration. The time spent starting that process is not part of a cart total.

Create a standalone Maven project using JDK 25. Put this in `pom.xml`. An *annotation processor* is compiler-time code that can read annotations and generate files. The compiler configuration explicitly enables processing and puts the JMH processor on its own path; the processor is not a runtime dependency.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>cart-benchmarks</artifactId>
    <version>1.0.0</version>

    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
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
        <finalName>benchmarks</finalName>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.0</version>
                <configuration>
                    <proc>full</proc>
                    <annotationProcessorPaths>
                        <path>
                            <groupId>org.openjdk.jmh</groupId>
                            <artifactId>jmh-generator-annprocess</artifactId>
                            <version>${jmh.version}</version>
                        </path>
                    </annotationProcessorPaths>
                </configuration>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-shade-plugin</artifactId>
                <version>3.6.0</version>
                <executions>
                    <execution>
                        <phase>package</phase>
                        <goals>
                            <goal>shade</goal>
                        </goals>
                        <configuration>
                            <createDependencyReducedPom>false</createDependencyReducedPom>
                            <transformers>
                                <transformer implementation="org.apache.maven.plugins.shade.resource.ManifestResourceTransformer">
                                    <mainClass>org.openjdk.jmh.Main</mainClass>
                                </transformer>
                            </transformers>
                        </configuration>
                    </execution>
                </executions>
            </plugin>
        </plugins>
    </build>
</project>
```

Put each public Java class in its own file under `src/main/java/com/example/jmh/`. Both implementations use a `long` accumulator. Measuring an `int` reduction against a `long` reduction would compare different behavior: an `int` total can overflow even when every line price fits in an `int`.

```java
package com.example.jmh;

import java.util.Arrays;

public final class CartTotals {
    private CartTotals() {
    }

    public static long sumWithLoop(int[] lineCents) {
        long total = 0L;
        for (int amount : lineCents) {
            total += amount;
        }
        return total;
    }

    public static long sumWithStream(int[] lineCents) {
        return Arrays.stream(lineCents).asLongStream().sum();
    }
}
```

JMH calls benchmark input and mutable data *state*. The `CartData` state has `Scope.Thread`, so each JMH worker gets its own instance. `@Param` supplies the requested cart length, and `@Setup(Level.Trial)` builds the input once for that instance, before the timed iterations use it. The fixed seed makes the values reproducible across the two implementations; they are still ordinary array contents, not literals embedded in the benchmark body.

```java
package com.example.jmh;

import java.util.SplittableRandom;
import java.util.concurrent.TimeUnit;

import org.openjdk.jmh.annotations.Benchmark;
import org.openjdk.jmh.annotations.BenchmarkMode;
import org.openjdk.jmh.annotations.Fork;
import org.openjdk.jmh.annotations.Level;
import org.openjdk.jmh.annotations.Measurement;
import org.openjdk.jmh.annotations.Mode;
import org.openjdk.jmh.annotations.OutputTimeUnit;
import org.openjdk.jmh.annotations.Param;
import org.openjdk.jmh.annotations.Scope;
import org.openjdk.jmh.annotations.Setup;
import org.openjdk.jmh.annotations.State;
import org.openjdk.jmh.annotations.Threads;
import org.openjdk.jmh.annotations.Warmup;

@BenchmarkMode(Mode.AverageTime)
@OutputTimeUnit(TimeUnit.NANOSECONDS)
@Threads(1)
@Fork(3)
@Warmup(iterations = 3, time = 1, timeUnit = TimeUnit.SECONDS)
@Measurement(iterations = 5, time = 1, timeUnit = TimeUnit.SECONDS)
public class CartTotalsBenchmark {
    @State(Scope.Thread)
    public static class CartData {
        @Param({"16", "1024"})
        public int size;

        int[] lineCents;

        @Setup(Level.Trial)
        public void setUp() {
            SplittableRandom random = new SplittableRandom(42);
            lineCents = new int[size]; // Allocate outside the timed operation.
            for (int lineIndex = 0; lineIndex < size; lineIndex++) {
                lineCents[lineIndex] = random.nextInt(1, 10_001);
            }
        }
    }

    @Benchmark
    public long loop(CartData data) {
        return CartTotals.sumWithLoop(data.lineCents); // JMH consumes the total.
    }

    @Benchmark
    public long stream(CartData data) {
        return CartTotals.sumWithStream(data.lineCents);
    }
}
```

Build, list the available benchmarks, then run only this comparison. The filter is a regular expression; it keeps other examples in this lesson out of the scored run. Save JSON so you can inspect more than the console summary.

```bash
mvn -version
mvn clean package
java -jar target/benchmarks.jar -l
java -jar target/benchmarks.jar \
  'com\.example\.jmh\.CartTotalsBenchmark\.(loop|stream)' \
  -rf json -rff target/cart-totals.json
```

The example schedules two methods × two sizes × three forks × eight one-second intervals: 96 seconds of configured warmup and measurement, plus process startup and other overhead. If listing fails because JMH cannot find `META-INF/BenchmarkList`, check that annotation processing ran and that you launched the executable JAR.

**Key points**
- Maven must run the JMH annotation processor; the runtime dependency alone cannot generate the harness.
- Put data preparation outside the timed operation when production already has that data.
- Return the computed total and keep the two implementations equivalent.

## Under the Hood

There are three separate events: Java compilation builds the harness, the launcher starts a trial, and the worker executes the timed loop. Separating them explains why an annotation can change the experiment without adding a reflective call to every measured operation.

### At Build Time

`javac` runs the processor from `jmh-generator-annprocess`. The processor reads `@Benchmark` methods and their configuration, then generates Java source that calls the declared benchmark directly. For `CartTotalsBenchmark.loop`, look for `CartTotalsBenchmark_loop_jmhTest` in the `jmh_generated` package. The generated entry point for average time is `loop_AverageTime`; its timing loop is in `loop_avgt_jmhStub`.

The processor also writes `META-INF/BenchmarkList`, which maps discoverable benchmarks to generated targets and carries configuration, and `META-INF/CompilerHints`, which carries compiler directives for JMH. The generated Java sources are compiled into ordinary class files. `@Benchmark` is not a switch that times a method whenever application code calls it.

### From Launch to a Timed Iteration

```mermaid
sequenceDiagram
    participant H as Host
    participant F as Fork
    participant W as Worker
    participant G as Harness
    participant C as Cart benchmark
    H->>F: Start forked JVM
    F->>H: Connect and request action plan
    H-->>F: Return action plan
    F->>W: Run next iteration
    W->>G: Invoke iteration entry
    G->>CartData: If needed, create state, assign size, then call setUp()
    par Worker runs the timing loop
        G->>InfraControl: Announce warmup readiness
        G->>G: Read start clock
        loop Run at least once, repeat while isDone is false
            G->>C: Call loop
            C-->>G: Return total
            G->>G: Consume total and count op
            G->>InfraControl: Read isDone
        end
        G->>G: Read stop clock
    and Coordinator controls the interval
        F->>InfraControl: Await warmup readiness
        F->>F: Wait for the configured interval
        F->>InfraControl: Set isDone
    end
    G-->>W: Return worker result
    W-->>F: Return worker task result
    F->>F: Build iteration result
    opt Measurement iteration
        F-->>H: Send iteration result for scoring
    end
```

1. **Host** runs `org.openjdk.jmh.Main` and calls `Runner.run()` for the benchmark run. `Runner` reads the benchmark list, applies the filter, and schedules combinations of method, mode, and parameters. It starts **Fork**, whose entry point is `ForkedMain`. The two processes exchange the plan and results over a local socket.
2. In **Fork**, `ForkedMain` delegates benchmark execution to `ForkedRunner`. A `BenchmarkHandler` dispatches iteration work to **Worker**. In this example there is one benchmark worker; the coordinator that controls the interval is not the worker totaling carts.
3. **Worker** enters **Harness** through the generated iteration method. JMH resolves the entry by reflection, but the call inside the timed loop is an ordinary Java call to the benchmark method.
4. **Harness** prepares the **Cart benchmark** and its input state if needed. The generated state initialization creates the instance, assigns the selected `@Param` value to `size`, and calls `setUp()`. With `Scope.Thread`, the worker retains its own state across iterations in the trial.
5. **Harness** reads the start clock with `System.nanoTime()` when it enters the timing stub. The clock bounds the loop rather than timing each individual cart.
6. On each pass, **Harness** calls `loop` on **Cart benchmark**, receives a `long`, passes it to the primitive overload of `Blackhole.consume(...)`, and increments the operation count. `Blackhole` is JMH’s result consumer: it gives the computation an observable use without adding printing, collection growth, or a shared application counter.
7. In parallel, the coordinator in **Fork** signals the end of the iteration through a shared volatile stop flag in `InfraControl`. **Harness** sees the flag when it checks the loop condition. The signal does not interrupt a cart total already in progress.
8. **Harness** reads the stop clock and returns the worker result to **Worker**. For this single-worker, average-time experiment, the iteration score is elapsed time divided by the number of measured cart totals, expressed in `ns/op`.
9. **Fork** collects the task result from **Worker** and builds the iteration result. It sends each measurement iteration result to **Host** as it is produced. **Host** summarizes measurement iterations across forks for each benchmark configuration. Warmup scores may appear in the console, but they do not contribute to the final score.

On HotSpot, the *just-in-time compiler*, or JIT, compiles frequently executed Java code to machine code as the trial runs. During warmup, the JVM collects execution profiles and may compile the same method more than once. It can inline helper calls or recompile after a new execution path invalidates an earlier assumption. This can continue during measurement. A fresh fork starts with fresh JVM profiles and compiled code, but it still shares the machine’s workload, power limits, and temperature with other processes.

The timed loop amortizes the clock reads over many operations. It does not remove the loop’s own accounting, result consumption, or stop checks. For very small operations, those costs matter. Do not mechanically subtract an empty benchmark: the empty body and the real body can compile into different machine code, so their costs need not combine by simple addition.

### See It Yourself

List the metadata and generated class in the JAR. Then inspect the generated Java for the iteration entry, the timing stub, the clock calls, the result consumer, and the stop check. Finally, ask HotSpot to print compilation activity in one diagnostic fork.

```bash
jar tf target/benchmarks.jar | \
  grep -E 'META-INF/(BenchmarkList|CompilerHints)|CartTotalsBenchmark.*jmhTest'

grep -nE 'loop_(AverageTime|avgt_jmhStub)|Blackhole|blackhole\.consume|System\.nanoTime|isDone' \
  target/generated-sources/annotations/com/example/jmh/jmh_generated/CartTotalsBenchmark_loop_jmhTest.java

java -jar target/benchmarks.jar \
  'com\.example\.jmh\.CartTotalsBenchmark\.loop' \
  -p size=1024 -f 1 -wi 3 -i 2 \
  -jvmArgsAppend '-XX:+PrintCompilation'
```

Look for compilation activity during warmup and again during measurement. A helper might not appear as a separate compilation if it is inlined. Use this run to understand the execution, not as the score you publish: logging adds work and can change timing.

**Key points**
- Build-time generation creates the entry point; runtime reflection does not sit inside the per-operation loop.
- A worker times repeated calls, and a coordinator signals when to stop.
- Warmup gives the JVM a chance to optimize; it does not guarantee that optimization is finished.

## Keep the Optimizer and Workload Honest

The harness controls how the code is measured. You still control what code survives optimization and whether its inputs represent the decision you are making.

```mermaid
flowchart TD
    A["Benchmark body"] --> B{"Does the result matter?"}
    B -->|"No"| C["Unused work may disappear"]
    B -->|"Yes"| D{"Are inputs compile-time constants?"}
    D -->|"Yes"| E["Only a constant may remain"]
    D -->|"No"| F["Check the workload shape"]
```

1. Read the **Benchmark body** and ask **Does the result matter?** Follow the computed value to a return, a consumer, or a required side effect.
2. On **No**, **Unused work may disappear**. The compiler can remove work that has no observable effect, a transformation called *dead-code elimination*.
3. On **Yes**, ask **Are inputs compile-time constants?** Consuming the result does not require the original arithmetic to run.
4. On **Yes** to that second question, **Only a constant may remain**. Evaluating a known expression before it runs is called *constant folding*.
5. On **No**, **Check the workload shape**. Real array contents prevent the literal-expression mistake, but repeating one cart may still make the data much easier to access than it is in checkout.

These two methods are intentionally wrong. The first gives the computed total no observable use. The second gives JMH a result but not a cart-totaling operation.

```java
package com.example.jmh;

import org.openjdk.jmh.annotations.Benchmark;

public class BrokenCartTotalsBenchmark {
    @Benchmark
    public void discardedTotal(CartTotalsBenchmark.CartData data) {
        CartTotals.sumWithLoop(data.lineCents); // The total is never observed.
    }

    @Benchmark
    public long foldedTotal() {
        return 1_250L + 2_899L + 499L; // javac can emit one constant.
    }
}
```

In `CartTotalsBenchmark`, the methods return a total derived from array contents supplied by state. That fixes both mistakes. It is still fine for the JVM to inline code or remove allocations that need not exist. The point is to preserve the operation’s observable behavior, not to force the JVM to execute Java source line by line.

```bash
mvn package
javap -c -classpath target/classes com.example.jmh.BrokenCartTotalsBenchmark
```

Inspect `foldedTotal` for a constant load followed by a return, rather than additions. `discardedTotal` is a different case: the bytecode can still contain the call even if the JIT removes work after compiling it. Bytecode inspection alone cannot tell you how much work the machine code does.

### Change the Working Set

A *working set* is the data your operation repeatedly touches. One 1,024-line cart has 4 KiB of `int` payload. Reusing that same array can make access cheaper than rotating through many carts. The next experiment holds the number of lines per cart fixed and changes the number of arrays visited. At 4,096 carts, the arrays contain 16 MiB of integer payload per worker, before array headers and references. That does not guarantee a particular cache hit rate; it gives you a way to test sensitivity to a larger working set.

```java
package com.example.jmh;

import java.util.SplittableRandom;
import java.util.concurrent.TimeUnit;

import org.openjdk.jmh.annotations.Benchmark;
import org.openjdk.jmh.annotations.BenchmarkMode;
import org.openjdk.jmh.annotations.Level;
import org.openjdk.jmh.annotations.Mode;
import org.openjdk.jmh.annotations.OutputTimeUnit;
import org.openjdk.jmh.annotations.Param;
import org.openjdk.jmh.annotations.Scope;
import org.openjdk.jmh.annotations.Setup;
import org.openjdk.jmh.annotations.State;

@State(Scope.Thread) // Keep the mutable cursor private to each worker.
@BenchmarkMode(Mode.AverageTime)
@OutputTimeUnit(TimeUnit.NANOSECONDS)
public class CartWorkingSetBenchmark {
    @Param({"1", "4096"})
    public int cartCount;

    private int[][] carts;
    private int nextCartIndex;

    @Setup(Level.Trial)
    public void setUp() {
        SplittableRandom random = new SplittableRandom(42);
        carts = new int[cartCount][1024];
        for (int[] cart : carts) {
            for (int lineIndex = 0; lineIndex < cart.length; lineIndex++) {
                cart[lineIndex] = random.nextInt(1, 10_001);
            }
        }
        nextCartIndex = 0;
    }

    @Benchmark
    public long loop() {
        return CartTotals.sumWithLoop(nextCart());
    }

    @Benchmark
    public long stream() {
        return CartTotals.sumWithStream(nextCart());
    }

    private int[] nextCart() {
        int[] cart = carts[nextCartIndex];
        nextCartIndex++;
        if (nextCartIndex == carts.length) {
            nextCartIndex = 0;
        }
        return cart;
    }
}
```

Here, choosing the next array is part of every timed operation. Compare `loop` with `stream` within this experiment; do not subtract its score from the earlier benchmark and call the difference a cache cost. Also, do not switch this mutable state to `Scope.Benchmark` just to save memory. That scope shares one state instance across workers in a trial, so multiple workers would race on `nextCartIndex`. With `Scope.Thread`, increasing the worker count instead increases the total input footprint. Neither shape automatically models a real checkout service.

```bash
mvn package
java -jar target/benchmarks.jar \
  'com\.example\.jmh\.CartWorkingSetBenchmark\.(loop|stream)' \
  -t 1 -f 3 -wi 3 -i 5 -w 1s -r 1s \
  -rf json -rff target/cart-working-set.json
```

If two implementations have similar average time, check whether they create different amounts of garbage. Rerun the same filter and settings separately with `-prof gc`. Look at `gc.alloc.rate.norm`, the profiler’s allocation estimate in bytes per operation. It is not a count of objects retained in the live heap, and it does not identify the allocating stack. Under sustained service load, higher allocation can increase garbage-collection work even when the single-worker timing difference is small.

**Key points**
- Preserve the result and feed the computation runtime data; either fix on its own can be insufficient.
- Test working-set size separately from input length when data reuse could change the comparison.
- Match state sharing to the workload, and use allocation measurements to investigate timing results.

## What JMH Is NOT

```mermaid
flowchart TD
    A["What do you need to know?"] --> B["Is the total correct?"]
    A --> C["Can checkout handle traffic?"]
    A --> D["Where does checkout spend time?"]
    A --> E["Which total is cheaper in isolation?"]
    B --> F["Correctness check"]
    C --> G["Service load test"]
    D --> H["Production profile"]
    E --> I["JMH run"]
```

1. Start at **What do you need to know?** because each branch needs different evidence.
2. **Is the total correct?** leads to a **Correctness check** with known expected values.
3. **Can checkout handle traffic?** leads to a **Service load test** that sends requests and observes the whole service.
4. **Where does checkout spend time?** leads to a **Production profile** that observes where representative executions spend resources.
5. **Which total is cheaper in isolation?** leads to a **JMH run** that holds inputs and execution settings constant for the comparison.

### A Correctness Test

JMH consuming a value does not mean the value is right. Even agreement between two implementations is not proof if both make the same mistake. Before trusting their timing comparison, check both against expected totals, including a case that would overflow an `int`.

```java
package com.example.jmh;

public final class CartTotalsCheck {
    private CartTotalsCheck() {
    }

    public static void main(String[] args) {
        check(new int[0], 0L);
        check(new int[]{1_250, 2_899, 499}, 4_648L);
        check(new int[]{Integer.MAX_VALUE, Integer.MAX_VALUE}, 4_294_967_294L);
    }

    private static void check(int[] lineCents, long expected) {
        long loopTotal = CartTotals.sumWithLoop(lineCents);
        long streamTotal = CartTotals.sumWithStream(lineCents);
        if (loopTotal != expected || streamTotal != expected) {
            throw new AssertionError(
                    "Expected " + expected + ", loop=" + loopTotal + ", stream=" + streamTotal);
        }
    }
}
```

```bash
mvn compile
java -cp target/classes com.example.jmh.CartTotalsCheck
```

### A Load Test

A load test drives the service with a defined workload and measures how it responds. That workload can specify an arrival rate or a number of concurrent clients. JMH workers are not checkout clients: they run code as fast as the harness lets them, with no HTTP request parsing, request queues, or downstream waits in this example. More JMH threads can show contention for CPU or memory, but they cannot show what happens when requests arrive faster than the service can accept them.

To measure total cart operations per second in the isolated experiment, override the mode with `-bm thrpt` and choose seconds with `-tu s`. Keep the result separate from the `ns/op` run.

```bash
java -jar target/benchmarks.jar \
  'com\.example\.jmh\.CartTotalsBenchmark\.(loop|stream)' \
  -p size=1024 -bm thrpt -tu s
```

If your production target is checkout’s p99 latency—the response time at or below which 99 percent of observed requests finish—measure it at the service boundary. Queueing can dominate that number even when the cost of totaling a cart goes down.

### A Production Profiler

A profiler observes a running program to help identify where time or other resources go. JMH starts with a function you chose. It cannot tell you whether that function accounts for enough of checkout’s real cost to justify changing it.

For a running HotSpot checkout process, Java Flight Recorder can collect execution samples and other JVM events. Set `CHECKOUT_PID` to the process ID and run the command as an account permitted to attach to it. Use an absolute output path writable by the target process.

```bash
jcmd -l
jcmd "$CHECKOUT_PID" JFR.start name=checkout settings=profile \
  duration=60s filename=/tmp/checkout.jfr
```

If totaling rarely appears in a representative profile, a faster benchmark may be interesting but low priority. If it appears often, use the profile to choose which local operation and workload to reproduce.

**Key points**
- Verify the result with expected values before interpreting performance.
- A benchmark operation is not a service request, and throughput in the harness is not service capacity.
- Profile to find a worthwhile question; benchmark to isolate it; load-test to validate the change.

## Putting It All Together

Use the first run to check the experiment, not to announce a winner. In `target/cart-totals.json`, inspect `primaryMetric.rawData` for iteration scores grouped by fork. A steady climb or drop within a fork suggests the trial may not have settled. One fork consistently separated from the others is worth investigating before you report a single score.

```mermaid
flowchart TD
    A["JMH comparison"] --> B{"Repeatable and relevant?"}
    B -->|"No"| C["Revise the experiment"]
    B -->|"Yes"| D["Validate in checkout"]
    D --> E{"Target metric improves?"}
    E -->|"No"| F["Keep the baseline"]
    E -->|"Yes"| G["Ship with evidence"]
```

1. Run the **JMH comparison** for each method and cart size, retaining the raw scores and run settings.
2. Ask **Repeatable and relevant?** Check whether the difference persists across forks and applies to a cart size or workload the service actually handles.
3. On **No**, **Revise the experiment**. Investigate warmup drift, machine interference, or an unrealistic input pattern before making a claim.
4. On **Yes**, **Validate in checkout** under representative traffic, with the rest of the service configuration unchanged.
5. Ask **Target metric improves?** Choose the metric in advance, such as CPU use at a fixed request rate or p99 latency at peak load.
6. On **No**, **Keep the baseline**. An isolated improvement is not enough to justify a change that does not meet its goal.
7. On **Yes**, **Ship with evidence**. Save both the local comparison and the service result, including the conditions under which each holds.

For a confirmation run, keep the Java 25 build, JVM options, CPU allocation, and input configuration fixed. Record the JDK version and rerun with more forks or more warmup if the first run gave you a reason to do so. Fresh JVMs reduce dependence on one process’s compilation history; they do not protect you against thermal throttling or a busy machine. A close difference that changes direction between runs is inconclusive, not a recommendation to rewrite the stream.

```bash
java -version > target/java-version.txt 2>&1
java -jar target/benchmarks.jar \
  'com\.example\.jmh\.CartTotalsBenchmark\.(loop|stream)' \
  -f 5 -wi 5 -i 8 -w 1s -r 1s \
  -rf json -rff target/cart-totals-confirmation.json
```

When you report the result, state the operation, input sizes, worker count, JDK build, and whether allocation or working-set size changed the comparison. If the loop is faster only for warm, prebuilt carts, say exactly that. JMH gives you a way to defend a narrow performance claim; the production decision depends on whether that claim matters in checkout.

**Key points**
- Inspect variation within and between forks before trusting a summary score.
- Report the conditions that produced the difference, not just which method won.
- Let the service metric decide whether an isolated improvement is worth shipping.
