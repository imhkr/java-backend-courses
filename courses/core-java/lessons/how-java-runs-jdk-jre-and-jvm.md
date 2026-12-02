# How Java Runs: JDK, JRE and JVM

Maya writes a Java program that prints the total for three items at 450 cents each. On her laptop, `javac` turns the source file into a `.class` file, and `java` starts the program. The terminal prints `Total: 1350 cents`.

She copies the compiled file to a server with Java 21. Instead of printing the total, the program fails with `UnsupportedClassVersionError`. The source has not changed. The server simply cannot read the class-file format her Java 25 compiler produced.

Maya has two choices: run the program on Java 25, or deliberately build and test it for Java 21. She chooses Java 25 for this service, checks the version inside the deployment environment, and gets the same output she saw on her laptop.

The incident gives her a better question than “Is Java installed?” She now asks which tools build the program, which files she ships, and which runtime reads those files in production.

**The Java Development Kit (JDK) supplies the tools to build and run Java programs, the Java Runtime Environment (JRE) is the environment needed to run them, and the Java Virtual Machine (JVM) is the engine within that environment that executes compiled Java code.**

## From Source to a Running Program

A source file contains the text you write. The `javac` compiler checks that text and produces class files. A class file is a binary file that contains a class's description and, for ordinary Java methods, *bytecode*: instructions for the JVM rather than instructions for a particular processor. These are the files you can move from the build machine to the server.

The `java` command is a *launcher*: a program that starts the JVM and selects what Java code to run. The runtime includes more than the JVM. It also includes standard library classes such as `String` and `System`, plus native libraries that help those classes and the JVM work with the operating system. A bare JVM engine is not enough to run a normal Java application.

```mermaid
flowchart LR
    Source["Java source"] --> Compiler["javac"]
    Compiler --> Files["Class files"]
    Files --> VM["JVM"]
    Launch["java launcher"] --> VM
    Library["Standard library"] --> VM
    VM --> Output["Terminal output"]
```
1. **Java source** goes into **javac**, which checks the program and translates it.
2. **javac** writes **Class files** containing bytecode and information such as class and method names.
3. **Class files** supply the application code that the **JVM** loads.
4. The **java launcher** starts the **JVM** and tells it which application class to run.
5. The **Standard library** supplies additional classes the **JVM** loads as the application needs them.
6. The **JVM** runs the application, which uses the standard library to write **Terminal output**.

The JDK is what you install to develop Java. It contains the runtime and tools such as `javac`, `javap` for inspecting class files, and `jar` for packaging them. You can also deploy a JDK and run your program with it. The presence of `javac` on that machine does not mean your program is compiled from source every time it starts.

*JRE* is useful as a name for the runtime role, but it does not imply a separately installed product or a `jre` directory inside your JDK. A modern JDK has its own runtime. You can deploy that JDK, use a runtime-only distribution where one is available, or build a runtime image with `jlink`, a JDK tool that assembles the Java modules your application needs. A *module* here is a named group of Java packages and resources. You do not need to make your application modular to follow this lesson.

The separation buys you portability. The same class files can run on macOS and Linux when each machine has a compatible runtime for its operating system and processor. The runtimes themselves are platform-specific. If your application depends on a native library, a particular filesystem layout, or a command installed only on one system, moving the class files does not move those dependencies.

**Key points**
- `javac` produces class files; `java` launches a program from them.
- A JDK includes a runtime and development tools; the JVM is one part of the runtime.
- Class files can travel between platforms, but the runtime and native dependencies must fit the destination.

## Build and Run the Total Calculator

Install a Java 25 JDK and open a terminal in a scratch directory. `PATH` is the list of directories your shell searches for commands. Check the two commands it will actually use, rather than relying on the version shown by an editor or installer.

```bash
command -v java
command -v javac
java --version
javac --version
```

Both version commands should report Java 25 for this exercise. The paths help if one command is found in a different installation from the other. Some systems use wrappers or symbolic links, so use the version output to confirm what each command ultimately runs.

Save this file as `src/com/example/launch/OrderTotal.java`. A *package* is a namespace for Java classes. The package `com.example.launch` and the class name `OrderTotal` together give the full class name `com.example.launch.OrderTotal`. The `main` method is the entry point: the method the launcher asks the JVM to run. This example uses the conventional `public static void main(String[] args)` form, where `args` receives any application arguments from the command line.

```java
package com.example.launch;

public class OrderTotal {
    public static void main(String[] args) {
        int totalCents = totalCents(3, 450);
        System.out.println("Total: " + totalCents + " cents");
    }

    private static int totalCents(int quantity, int unitPriceCents) {
        return quantity * unitPriceCents;
    }
}
```

Use separate commands for the build and the run. `-d` tells `javac` where to write class files. `-cp` sets the *class path*, the list of directories or archives where the runtime can look for application classes. Here the list contains just `out`.

```bash
mkdir -p out
javac -d out src/com/example/launch/OrderTotal.java
java -cp out com.example.launch.OrderTotal
```

```text
Total: 1350 cents
```

```mermaid
flowchart TD
    Src["OrderTotal.java"] --> Build["javac with output directory out"]
    Build --> File["out/com/example/launch/OrderTotal.class"]
    File --> Root["Class path root out"]
    Root --> Run["java with the full class name"]
    Run --> Result["Total: 1350 cents"]
```
1. **OrderTotal.java** is the source file passed to **javac with output directory out**.
2. **javac with output directory out** creates **out/com/example/launch/OrderTotal.class**, putting the class under its package path.
3. **out/com/example/launch/OrderTotal.class** sits beneath **Class path root out**. The root comes before the `com` directory, not after it.
4. **java with the full class name** uses **Class path root out** and looks up `com.example.launch.OrderTotal` as `com/example/launch/OrderTotal.class`.
5. **java with the full class name** runs `main`, which calls the calculation and prints **Total: 1350 cents**.

A common mistake is to point the class path at the directory that directly contains the class file. With the full class name still on the command line, the loader appends the package path again. Another mistake is to pass a filesystem path where this launch form expects a class name. Use the first two lines as comparisons; the last line is the one to keep.

```bash
java -cp out/com/example/launch com.example.launch.OrderTotal  # Wrong: root is too deep.
java -cp out out/com/example/launch/OrderTotal.class           # Wrong: not a class name.
java -cp out com.example.launch.OrderTotal                     # Right: root and full name.
```

For a quick experiment, `java src/com/example/launch/OrderTotal.java` is also valid with the JDK. That is *source-file mode*: the launcher compiles the source for that invocation and runs it without leaving an `out` directory of class files. It saves a command when you are experimenting. Use the two-command form here because you want to see and inspect exactly what crosses the boundary between build and run.

**Key points**
- The compiler writes the package directory structure under the `-d` destination.
- The class path starts above the package directories; the launch target is the full class name.
- Source-file mode is convenient for experiments, but a separate build produces files you can inspect and deploy.

## Under the Hood

Follow `OrderTotal` across the two commands. The important boundary is that `javac` finishes before the production `java` process begins. The compiler checks Java source. The JVM loads and checks class files. These checks solve different problems, and they happen in different processes in this example.

```mermaid
sequenceDiagram
    participant S as Shell
    participant C as javac
    participant J as java
    participant V as JVM
    participant L as App loader
    S->>C: Compile OrderTotal.java
    C-->>S: Write class file and exit
    S->>J: Launch OrderTotal
    J->>V: Create VM
    J->>L: Find the main class
    L->>V: Define OrderTotal from bytes
    V->>V: Link and initialize
    J->>V: Invoke main
    V->>V: Run bytecode and print total
```
1. **Shell** starts **javac** with `OrderTotal.java` and the output directory.
2. **javac** writes the class file to disk and exits, returning control to **Shell**. It does not send the class bytes to the shell.
3. **Shell** starts a separate **java** process and passes the class path and full class name.
4. **java** creates the **JVM**, which sets up the structures and threads needed to run an application.
5. **java** asks for the class that contains the entry point. The request reaches **App loader**, the application class loader used for this class-path launch.
6. **App loader** finds the class file and supplies its bytes to the **JVM** so it can define `OrderTotal`.
7. The **JVM** links `OrderTotal` and initializes it before `main` runs. Some references can still be resolved later.
8. **java** invokes `main` through the **JVM**. The two previous steps show work that must be done by the time the method body starts, not a separate launcher API call for each operation.
9. The **JVM** executes the application on the `main` thread. The code calls the standard library to print the total.

### What the Compiler Leaves on Disk

`javac` parses the source and checks that the names and types make sense. For instance, it checks that `totalCents` can take two `int` arguments and return an `int`. It emits a class file with a format version, a description of the class, and the methods' bytecode. With the default target of Java 25, the class-file major version is 69. A runtime that does not support that version cannot proceed to `main`, even if the source uses only basic arithmetic.

The file also contains a *constant pool*, a table holding constants and symbolic references used by the class. A symbolic reference describes a class, field, or method by information such as its name and type, rather than by a memory address. For example, the call to `println` refers to a method on `java.io.PrintStream`. Its real target in a running process is not something `javac` can write as a machine address. That process does not exist yet.

### What the Launcher and JVM Set Up

The `java` launcher in an OpenJDK HotSpot distribution is a native program, meaning the operating system can execute it directly. It starts HotSpot, the JVM implementation used in this walkthrough. The *JVM specification* defines the class-file format and execution rules; HotSpot is a program that implements those rules. Other JVM implementations can make different choices internally.

On startup, HotSpot sets up the *heap*, an area shared by threads where Java objects can live, along with space for class metadata, which describes loaded classes. The `main` thread executes the entry point. The VM can also start background threads for work such as garbage collection, which reclaims space used by objects that are no longer reachable, and compilation to native instructions. Reserve and use are different: setting up these areas does not mean the application already has objects filling them.

The launcher uses `sun.launcher.LauncherHelper.checkAndLoadMain` as part of finding the entry class. The application loader in this OpenJDK setup is `jdk.internal.loader.ClassLoaders$AppClassLoader`. The API type to know is `java.lang.ClassLoader`; the internal names are useful for recognizing a trace, not for writing application code. The application loader delegates to its parent before looking for `OrderTotal` in `out`. Standard classes such as `java.lang.Object` are available through the built-in loading machinery rather than copied into your output directory.

When the JVM defines `OrderTotal` from its bytes, it records class metadata, including the method descriptions and bytecode, and makes the class representable by a `java.lang.Class` object. This is *loading*. Once loaded, a class can be shared by the threads that use that definition. The JVM does not look for the file again on every method call.

### What Must Happen Before the Method Runs

*Linking* prepares a loaded class for execution. Verification checks rules the JVM relies on: for instance, the values passed to an integer multiplication instruction must be integers. Preparation sets up static fields, which belong to a class rather than to an individual object, and gives them initial default values. Resolution turns symbolic references into actual classes, fields, or methods. Resolution can happen as references are needed, so do not expect all classes mentioned in a file to load at launch.

*Initialization* runs the class's static initialization code, if there is any. `OrderTotal` has no static field initializers or static blocks, so there is no application work to see at this step. The distinction matters later: a class can be loaded without running its static initialization code. Before the JVM enters `OrderTotal.main`, the entry class must be initialized.

Invoking `main` creates a new *stack frame*, a record for that call on the executing thread's JVM stack. It holds local variables and an *operand stack*, a working area for instruction inputs and results. Calling `totalCents` creates another frame in the ordinary bytecode execution model. That method loads its two integer parameters, multiplies them with `imul`, and returns the value with `ireturn`. The caller keeps the result, builds the message, and calls `println` on the `PrintStream` referenced by `System.out`.

### Why the Same Code Can Run Differently Over Time

HotSpot can start by interpreting bytecode: its interpreter carries out the instructions without first compiling the whole method into machine code. As the application runs, HotSpot can collect information about which methods and paths run often. Its *just-in-time compiler*, or JIT compiler, can turn frequently executed code into native instructions and store those instructions in a memory area called the *code cache*. Later calls can execute the compiled version. The JIT may also use *inlining*, replacing a call with the called method's work inside compiled code.

That division keeps startup from waiting for every method to be optimized and lets the compiler spend time where it can help. The cost is that a fresh process may behave differently from one that has been serving traffic for a while. There is no promise that this calculator runs long enough for `totalCents` to be compiled by the JIT. `javac` compiling it to bytecode at build time and HotSpot compiling it to machine code at run time are separate events.

### See It Yourself

Run the first command to inspect the class file with `javap`. The second passes a logging option to HotSpot. Options for the JVM go before the class name; arguments after the class name go to `main`.

```bash
javap -classpath out -p -c -verbose com.example.launch.OrderTotal
java -Xlog:class+load=info -cp out com.example.launch.OrderTotal
```

In the `javap` output, look for `major version: 69`, the constant pool, and `imul` in `totalCents`. The `-p` option includes the private method in the listing. In the HotSpot log, look for the line containing `com.example.launch.OrderTotal` and its source location. Expect other class-load lines too: the runtime loads classes to start the application and print even one line. This log tells you when and from where a class loads, not when each of its methods runs.

**Key points**
- `javac` writes bytecode and symbolic references, not native machine instructions.
- Loading, linking, and initialization solve different problems before or during execution.
- Each thread has its own execution stack; class metadata and the heap are shared.
- HotSpot can interpret code first and compile frequently executed paths later.

## Where Launches Fail in Production

A program can fail before it has written a single application log line. Start with the runtime that actually launches it and the file the runtime is trying to load. If a service runs in a container, a packaged application isolated from much of the host environment, check inside the container or its launch environment. `java --version` on your workstation says nothing about that runtime.

```mermaid
flowchart TD
    Start["Launch failure or early slowness"] --> Match{"What do you observe?"}
    Match -->|Version error| Version["Check runtime and class-file version"]
    Match -->|Class not found| Paths["Check class name and class path"]
    Match -->|Slow startup or slow first requests| Warm["Measure startup and compare early and warmed requests"]
```
1. **Launch failure or early slowness** sends you to **What do you observe?** Use the actual exception or timing, rather than treating every symptom as a class-path problem.
2. For a **Version error**, **Check runtime and class-file version**. The runtime found bytes but may not support their format.
3. For **Class not found**, **Check class name and class path**. If the entry class cannot be found, verify the package path and launch root. If a dependency cannot be found, inspect the deployed dependencies too.
4. For **Slow startup or slow first requests**, **Measure startup and compare early and warmed requests**. Measure time to readiness separately from request latency so that work before readiness is not confused with work on early requests.

### Match the Build Target to the Runtime

The usual solution for a Java 25 service is to deploy Java 25 and test the built files there. An older target makes sense only when a deployment requirement calls for it. If you intentionally support Java 21, `javac --release 21` asks the Java 25 compiler to use the supported Java 21 language level, class-file target, and standard API surface. It does not transform third-party dependencies or prove that they work on Java 21.

For the following contrast, suppose Java 21 is the required runtime and `JAVA21_HOME` points to an installed Java 21 runtime. The calculator uses no API that prevents this older target. The first launch is expected to fail; the second should print the total. Run the two pairs separately if your shell stops at the first failed command.

```bash
mkdir -p out25 out21

javac -d out25 src/com/example/launch/OrderTotal.java
"$JAVA21_HOME/bin/java" -cp out25 com.example.launch.OrderTotal  # Wrong: Java 25 bytes.

javac --release 21 -d out21 src/com/example/launch/OrderTotal.java
"$JAVA21_HOME/bin/java" -cp out21 com.example.launch.OrderTotal  # Right: test on the target.
```

Setting a target class-file version alone is not enough if you also compile against APIs missing from the target runtime. This is why `--release` matters. It can catch a call to a newer standard API at build time rather than leaving the old runtime to fail when the call is first used. Separate output directories also keep the example honest: an old class file in a reused directory can otherwise make a compatibility test misleading.

### Do Not Confuse Startup With Readiness

A command-line calculator has one job, and its first invocation is the whole program. For a backend service, process startup and the ability to serve traffic are different milestones. A process can be alive while it is still loading classes or while an expensive static initializer blocks other threads waiting to use that class. If many fresh copies start together under load, they each pay their own startup costs and compete for CPU.

Do not infer steady performance from a single run, or dismiss every slow first request as JIT warmup. A first request can also open a database connection or fill an application cache. Measure elapsed time from process launch to the first successful request, then measure response times after the service has been running under representative load. If traffic reaches the process before required initialization is done, change when you mark it ready to receive requests. Do not add an arbitrary sleep to hide the difference.

**Key points**
- Check the runtime and artifact in the launch environment, not just on the build machine.
- Use `--release` for an intentional older target and run tests on that target.
- Measure startup and steady-state performance separately; class loading is only one possible cost.

## What the JDK, JRE and JVM Are NOT

The three names describe roles, not three downloads that every deployment needs. They also do not determine how your application was packaged or guarantee that every Java program can run everywhere.

```mermaid
flowchart LR
    JDK["JDK"] --> Tools["Development tools"]
    JDK --> Runtime["Runtime"]
    Runtime --> VM["JVM engine"]
    Runtime --> Lib["Runtime libraries"]
    App["Application class files"] --> VM
```
1. **JDK** provides **Development tools** such as `javac`, `jar`, and `javap`.
2. **JDK** also includes a **Runtime**, so a separate runtime install is not required to launch an application with that JDK.
3. **Runtime** includes a **JVM engine** that loads and executes classes.
4. **Runtime** also provides **Runtime libraries** that application and platform code use. The engine is not those libraries.
5. **Application class files** go to the **JVM engine** to execute. They come from your build or a dependency, not from your installed runtime.

### The JDK Is Not Your Application Package

A *JAR*, or Java archive, groups class files and resources into one file. An ordinary JAR does not contain a runtime and does not automatically include its dependencies. Shipping a JAR and shipping a JDK are separate choices. For this calculator, the only classes outside the JAR are part of the standard library, so a compatible runtime is sufficient.

```bash
jar --create --file order-total.jar \
    --main-class com.example.launch.OrderTotal -C out .
java -jar order-total.jar
```

`--main-class` records the entry point in the archive's *manifest*, a file containing package metadata for tools and the launcher. With `java -jar`, the launcher takes the entry class from that manifest. Without that entry, this launch form cannot select a `main` method. Merely giving a file the `.jar` extension does not make it runnable.

### The JRE Is Not a Second Mandatory Install

If the server already runs the application with a Java 25 JDK, it already has the runtime it needs. A runtime-only distribution or a custom image can be useful if you want to deploy fewer tools or libraries. In exchange, you must know which runtime components are required and test that the resulting image supports the whole application. Do not assume a smaller image is a faster JVM; size and execution behavior are different concerns.

### The JVM Is Not the Java Source Compiler

In the normal class-file launch, the JVM never reads `OrderTotal.java`. It cannot tell you which line contains a misspelled source variable it has never seen; that is the source compiler's job. The JIT compiler uses loaded bytecode, not Java source, to generate machine code while the JVM is running. Even when `java` accepts a `.java` filename, its source-file mode uses a source compiler before execution. The command spelling changes, but the jobs remain distinct.

**Key points**
- A normal JAR packages application code and resources, not the JVM.
- A deployed JDK already supplies a runtime; a separate JRE install is optional, not a prerequisite.
- Source compilation and just-in-time compilation have different inputs and happen at different times.

## Putting It All Together

For Maya's calculator, make Java 25 a build and deployment decision, not an assumption about whichever `java` happens to be first on a machine's `PATH`. Compile once, package the result, and launch the same artifact with the runtime you intend to use on the server. That practice makes the boundary visible when a future release stops working.

```mermaid
flowchart LR
    Source["Calculator source"] --> Build["Java 25 JDK build"]
    Build --> Jar["Runnable JAR"]
    Jar --> Check["Launch on target runtime"]
    Check --> Output["Verify the total"]
```
1. **Calculator source** goes into **Java 25 JDK build**, which checks the source and writes class files with an explicit target release.
2. **Java 25 JDK build** packages those class files as a **Runnable JAR** and records the entry class.
3. **Runnable JAR** is the file you carry to **Launch on target runtime**. There is no source compilation in this step.
4. **Launch on target runtime** starts the JVM, loads the classes, and runs `main`. **Verify the total** checks that the shipped artifact actually completes its job.

On the build machine, run the following with the Java 25 JDK. The explicit release makes the intended target visible even if someone later tries the build with a newer compiler.

```bash
mkdir -p build/classes
javac --release 25 -d build/classes src/com/example/launch/OrderTotal.java
jar --create --file build/order-total.jar \
    --main-class com.example.launch.OrderTotal -C build/classes .
```

Put `order-total.jar` in the target working directory and run these commands there. The output check assumes a shell that supports command substitution and an application that writes just the expected line. If the launcher fails, `&&` prevents the comparison from running.

```bash
java --version
total=$(java -jar order-total.jar) &&
    test "$total" = 'Total: 1350 cents'
```

The final check succeeds silently. For a backend service, use the same principle but check the first operation a caller needs, such as a request that returns the expected order total. A running process is not the result you ship. A successful operation on the deployed runtime is.

If that check fails, work from the point where the chain broke. A compiler error is about the source or build inputs. A format-version error is about the class bytes and runtime. A missing entry class points to the launch configuration or archive contents. If the runtime reaches `main` and prints the wrong value, verify that it ran the intended artifact, then inspect the deployed calculation and its inputs.

**Key points**
- Make the Java target explicit and keep build output separate from source.
- Deploy the artifact you built and verify it with the runtime that will serve it.
- Diagnose failures at the boundary where they occur: build, launch, or application execution.
