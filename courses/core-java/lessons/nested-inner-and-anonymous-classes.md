# Nested, Inner and Anonymous Classes

You’re adding a CSV export for invoices. The first version puts filename validation, row counting, and progress reporting in one class. It works, but the next developer has to read the whole file to answer a simple question: which code belongs to an export run, and which code can work on its own?

You could move every piece into its own file. That helps when another part of the application needs the same code. Here, though, a filename rule belongs to the exporter, and the object counting rows needs to know exactly which exporter created it.

Then you add a progress callback: an object the exporter calls after writing a row. The command-line runner prints a message; a test can supply a different callback. The exporter needs a name for the callback contract, but the runner doesn’t need a name for its one-off implementation.

The improved version puts each type where its purpose is clearest. The filename rule stays beside the exporter without holding an exporter reference. Each row-counting session belongs to one exporter. The runner defines its callback at the point where it passes it in.

**A nested class is declared inside another class or interface. An inner class is a nested class that is not explicitly or implicitly `static`. An anonymous class is an unnamed inner class. A class instance creation expression can declare one and create an instance in one step; an enum constant with a class body also declares an anonymous class.**

## Start With What the Object Needs

A *member class* is a class declared directly in the body of another class or interface, rather than inside a method or an expression. For an ordinary member class declared inside a class, `static` means its objects do not need an *enclosing instance*: a particular object of the outer class. Without `static`, an ordinary member class is inner. Member enum and record classes are implicitly static even if the modifier is omitted.

An *instance* is an object created from a class. A static member class can have constructors, instance fields, and many instances of its own. The word `static` says those instances do not need an enclosing instance. It does not say their fields are shared.

An inner member class has an enclosing instance. If `InvoiceExport.Session` is an inner member class, a session created by the January exporter stays associated with that exporter. Assigning the session to a different variable or passing it to a method doesn’t change the association. This is useful when the session exists to act on that exporter’s state.

A *local class* is declared inside a block, such as a method body, and can be named within its scope. *Scope* is the part of the source where a name can be used. An *anonymous class* has no source-level class name. Use an ordinary named local class when a short stretch of code needs to refer to the same implementation more than once. Use an anonymous class when the implementation is short and most readable at the point where it is created.

An *interface* declares a contract that other types can implement. An anonymous class can implement an interface or extend a class. A *lambda* is a compact way to supply the behavior for a *functional interface*: an interface that is not declared `sealed` and has one abstract method contract. Declarations that match public instance methods of `Object` do not count, and multiple compatible inherited declarations can represent the same contract. A one-method callback often reads better as a lambda; an anonymous class is useful when the implementation needs its own fields or an explicit object identity in the code.

```mermaid
flowchart TD
    A["Class belongs near exporter"] --> B["Member class"]
    A --> C["Block or expression"]
    B -->|Needs exporter object| D["Inner member class"]
    B -->|Does not need exporter object| E["Static member class"]
    C -->|Needs a name in the block| F["Local class"]
    C -->|One short implementation| G["Anonymous class"]
```
1. Start at **Class belongs near exporter**. Nest the class only if its purpose is easier to understand next to the export code. A type shared across unrelated features usually deserves its own top-level declaration.
2. Choose **Member class** when the type is part of the exporter’s design. Use **Inner member class** if every instance needs a particular exporter object; otherwise use **Static member class** so no such association is required.
3. Choose **Block or expression** when the implementation is relevant only to a short stretch of code. A **Local class** gives that block a name it can reuse; an **Anonymous class** keeps one short implementation beside the expression that creates it.

The first decision is about where readers should look for a type. The second is about which object the type needs at run time. Don’t make a class inner just because both declarations fit in the same file.

**Key points**
- Nest a class to express where it belongs, not to avoid creating a file.
- Start with a static member class unless each object needs an enclosing instance.
- Use local and anonymous classes when the implementation makes sense only at one call site or within one block.

## Build an Invoice Export

Put each public top-level class in a file named after it: `InvoiceExport.java` and `ExportDemo.java` in the `com.example.export` package. The example counts rows rather than writing a CSV file so you can focus on the objects and their relationships.

```java
package com.example.export;

import java.util.Objects;

public final class InvoiceExport {
    private final FileName fileName;

    public InvoiceExport(FileName fileName) {
        this.fileName = Objects.requireNonNull(fileName, "fileName");
    }

    public Session openSession(Progress progress) {
        return new Session(progress);
    }

    public static final class FileName {
        private final String value;

        public FileName(String value) {
            Objects.requireNonNull(value, "value");
            if (!value.endsWith(".csv") || value.length() == 4
                    || value.contains("/") || value.contains("\\")) {
                throw new IllegalArgumentException("Expected a bare CSV filename");
            }
            this.value = value;
        }

        public String value() {
            return value;
        }
    }

    @FunctionalInterface
    public interface Progress {
        void rowWritten(String fileName, int rowCount);
    }

    public final class Session {
        private final Progress progress;
        private int rowCount;

        private Session(Progress progress) {
            this.progress = Objects.requireNonNull(progress, "progress");
        }

        public void recordRow() {
            rowCount++;
            progress.rowWritten(InvoiceExport.this.fileName.value(), rowCount);
        }
    }
}
```

`FileName` checks a small contract: a nonempty name before `.csv`, with neither kind of path separator. It is not a complete filesystem safety policy. It can be constructed before the exporter because it doesn’t need an exporter instance. The `static` declaration makes that independence explicit.

`Session` is different. Its `rowCount` belongs to the session, while `fileName` belongs to the exporter. `InvoiceExport.this` means “the exporter enclosing this session.” The qualified form makes that distinction visible; `this` by itself in `recordRow()` means the session.

`Progress` sits beside the two classes, but it is an interface, not an inner class. A member interface is implicitly static. An implementation does not need an exporter reference merely because its interface is declared inside `InvoiceExport`. That is why the method accepts the filename as an argument.

```java
package com.example.export;

public final class ExportDemo {
    public static void main(String[] args) {
        String jobLabel = args.length == 0 ? "nightly" : args[0];
        var fileName = new InvoiceExport.FileName("invoices.csv");
        var exporter = new InvoiceExport(fileName);

        InvoiceExport.Progress reporter = new InvoiceExport.Progress() {
            @Override
            public void rowWritten(String reportedFile, int rowCount) {
                System.out.println(jobLabel + ": " + reportedFile + " row " + rowCount);
            }
        };

        var session = exporter.openSession(reporter);
        session.recordRow();
        session.recordRow();
    }
}
```

`new InvoiceExport.Progress() { ... }` does not instantiate the interface. It declares an unnamed implementation of `Progress` and creates an object of that class. The object can read `jobLabel` even after the expression completes. That use of a value declared outside the class is called *capture*.

A local variable used this way must be `final` or *effectively final*: it would still compile if you added `final` to its declaration. `jobLabel` is initialized once and never reassigned. The anonymous class is declared in the static `main` method, so it has no enclosing `ExportDemo` object. Capturing a local and having an enclosing instance are separate relationships.

```mermaid
flowchart TD
    A["ExportDemo"] --> B["FileName"]
    A --> C["InvoiceExport"]
    C -->|Stores| B
    A --> D["Reporter"]
    D -->|Captures| E["jobLabel value"]
    C -->|Creates| F["Session"]
    F -->|Uses enclosing instance| C
    F -->|Notifies| D
```
1. **ExportDemo** creates **FileName**, then creates **InvoiceExport** with it. **InvoiceExport** stores **FileName** so every session reports the same filename.
2. **ExportDemo** creates **Reporter**, the anonymous implementation of `Progress`. **Reporter** captures the **jobLabel value** so it can print the label without adding a parameter to the interface.
3. **InvoiceExport** creates **Session** when `openSession()` is called. **Session** uses its enclosing **InvoiceExport** to look up the filename, then notifies **Reporter** with that filename and its own row count.

For an accessible inner member class constructor, Java also allows `exporter.new Session(...)`. The expression before `.new` supplies the enclosing instance. This example instead makes the constructor private and exposes `openSession()`: callers ask the exporter for a session without having to know the construction syntax. The factory method doesn’t change which exporter owns the session.

**Key points**
- `new InvoiceExport.FileName(...)` needs a class name, not an exporter object.
- In `Session`, `this` means the session; `InvoiceExport.this` means its exporter.
- An anonymous class can capture a local even when declared in a static method.

## Under the Hood

The Java compiler, `javac`, translates source into *class files*: binary descriptions of classes, fields, methods, and instructions that the Java Virtual Machine (JVM) can load and run. Nesting changes how types are declared in source, but the compiler still emits separate class files. `InvoiceExport.FileName` produces `InvoiceExport$FileName.class`; `InvoiceExport.Session` produces `InvoiceExport$Session.class`. The anonymous reporter also gets a class file, such as `ExportDemo$1.class` for this source compiled with `javac`. The numbered name is a compiler detail, not a name to use in application code.

At compile time, `javac` checks that the anonymous class implements `Progress.rowWritten()`. It also checks that `jobLabel` is effectively final. The compiled reporter carries the captured `String` reference in its own state. It does not look up a live variable in `main` on every call. Moving the reference into the reporter lets the reporter outlive the method invocation that created it.

The compiler also turns the session’s use of `InvoiceExport.this` into an enclosing-instance reference that the session can read later. For this example, the compiled session has a field for that reference, and construction passes the exporter to the compiled constructor along with `Progress`. The source constructor lists only `Progress`; the compiler supplies the enclosing instance at the creation site. Don’t assume every inner class has a stored outer field: `javac` can omit that field when the implementation doesn’t need it. This session needs it because `recordRow()` reads the exporter.

`FileName` has no enclosing-instance parameter. Its class file records that it is a static member, but its `value` field belongs to each `FileName` object. The exporter’s constructor accepts a `FileName` reference for the same reason any constructor accepts another object: the program chose to give it that dependency.

Private access is a separate question from object ownership. The class files record a *nest*, a group of classes the JVM permits to access one another’s private members. The host belongs to the nest implicitly and lists the other members in `NestMembers`. Each non-host member points to the host with `NestHost`. This lets `Session` read `InvoiceExport`’s private `fileName` directly. The nest metadata grants access; the enclosing-instance reference tells the JVM which exporter’s field to read. A static member class can also access outer private state if its code has a reference to the relevant object.

```mermaid
sequenceDiagram
    participant Main as Main
    participant Exp as Exporter
    participant Ses as Session
    participant Name as FileName
    participant Rep as Reporter
    Main->>Rep: Construct with job label
    Main->>Exp: openSession with reporter
    Exp->>Ses: Construct with exporter and reporter
    Ses-->>Exp: Session constructed
    Exp-->>Main: Return session
    Main->>Ses: recordRow
    Ses->>Exp: Read fileName field
    Exp-->>Ses: FileName object reference
    Ses->>Name: value()
    Name-->>Ses: Return filename String
    Ses->>Rep: rowWritten with name and count
    Rep-->>Ses: Return after printing
    Ses-->>Main: Return to caller
```
1. **Main** constructs **Reporter** and supplies the captured job label. **Exporter** and its `FileName` already exist at this point.
2. **Main** calls `openSession` on **Exporter** with **Reporter**. **Exporter** constructs **Session**, supplying itself as the enclosing instance and passing **Reporter** as the callback.
3. **Session** finishes construction with its associations in place and its count initially zero. **Exporter** returns the session reference to **Main**.
4. **Main** calls `recordRow` on **Session**. **Session** increments its count and reads **Exporter**’s `fileName` field through its enclosing-instance reference. That read obtains a **FileName** object without calling an exporter getter. **Session** then calls `value()` on that object to obtain the filename string.
5. **Session** calls `rowWritten` on **Reporter** with the filename string and count. **Reporter** reads its captured label, prints the line, and returns to **Session**. **Session** returns to **Main**; the next call follows the same path with an incremented count.

At launch, the JVM loads the main class and starts `main`. It loads and links other classes as needed; merely nesting a declaration does not create an object. On first active use of a class, the JVM ensures it is initialized before proceeding. Each execution of the anonymous class creation expression creates a new reporter object at the Java language level. It does not generate a new class per invocation. Likewise, each call to `openSession()` creates a new session, not a new class.

At run time, the caller holds an object reference of type `Progress`. The compiled call uses `invokeinterface`, the JVM instruction for calling an interface method. The implementation selected depends on the object being called: here it’s the anonymous reporter’s `rowWritten()`. Substituting a different implementation changes what runs without changing `Session`.

Every call in the diagram runs on the thread that entered `main`. Nesting doesn’t create a thread or schedule a callback. `recordRow()` returns only after `rowWritten()` returns. If printing blocks, so does the export on that thread. If the callback throws, `recordRow()` exits with that exception after the counter has already advanced. Whether that is the desired contract is a design decision, not a property of nested classes.

### See It Yourself

From the directory containing `com/example/export`, use the Java 25 compiler and class-file disassembler. *Disassembly* shows compiled instructions and metadata in readable form.

```bash
javac -d out com/example/export/InvoiceExport.java com/example/export/ExportDemo.java
java -cp out com.example.export.ExportDemo

javap -classpath out -p -c 'com.example.export.InvoiceExport$Session'
javap -classpath out -p -c 'com.example.export.ExportDemo$1'
javap -classpath out -v com.example.export.InvoiceExport
```

```text
nightly: invoices.csv row 1
nightly: invoices.csv row 2
```

Quote the names containing `$` so the shell does not treat them as variable expansions. In the session disassembly, find the constructor’s exporter parameter, the field read in `recordRow()`, and `invokeinterface` for `Progress.rowWritten()`. In the reporter disassembly, find the field holding the captured label. In the verbose output for `InvoiceExport`, find `NestMembers`. These checks show three different things: which object the session uses, which value the reporter carries, and which classes can access one another’s private members.

**Key points**
- Class files represent nested and anonymous types separately from their enclosing types.
- Capture carries a value into an object; it doesn’t keep a local variable slot alive.
- Nest metadata grants private access; an enclosing-instance reference identifies a particular object.
- An ordinary callback call is synchronous regardless of how its implementation is declared.

## Keep Object Lifetimes Short

The *lifetime* of an object is the period during which it exists. Java’s garbage collector can reclaim an object once it is no longer reachable from the running application. An object is *reachable* when the runtime can get to it by following references from a starting point, such as a live thread or a static field of a loaded class.

A session holding its exporter is fine when both belong to the same export. The problem starts when you hand an object to something that lives longer than the export, such as a shared progress registry. If that object holds a reference to the exporter, the registry can keep the exporter and everything it references reachable long after the job finishes.

Consider a service that allocates a one-megabyte byte array for each export. A legacy dashboard keeps the most recently registered reporter. The reporter needs the filename, but this implementation gets it by reading the owning export object every time.

```java
package com.example.export;

import java.util.Objects;

public final class RetainingExportJob {
    private final String fileName;
    private final byte[] rowBuffer = new byte[1024 * 1024];

    public RetainingExportJob(String fileName) {
        this.fileName = Objects.requireNonNull(fileName, "fileName");
    }

    public InvoiceExport.Progress newReporter() {
        return new InvoiceExport.Progress() {
            @Override
            public void rowWritten(String reportedFile, int rowCount) {
                // Reading the field requires the enclosing job.
                System.out.println(fileName + " row " + rowCount);
            }
        };
    }
}
```

The dashboard’s single slot retains at most the latest such job through this path. A registry that accumulates one reporter per job can retain many. Under load, that distinction matters: completed jobs don’t free their buffers while those callbacks remain reachable. The memory cost comes from the objects each reporter keeps alive, not from the spelling of `new`.

Give the reporter only what it needs. A static member class makes the dependency visible in its constructor. In this deliberately small example the `Progress` interface already supplies `reportedFile`, so a stateless reporter using that argument would be simpler still. A stored string is useful when the reporter needs a fixed display label chosen when it is created.

```java
package com.example.export;

import java.util.Objects;

public final class DetachedExportJob {
    private final String displayLabel;

    public DetachedExportJob(String displayLabel) {
        this.displayLabel = Objects.requireNonNull(displayLabel, "displayLabel");
    }

    public InvoiceExport.Progress newReporter() {
        return new LabelReporter(displayLabel);
    }

    private static final class LabelReporter implements InvoiceExport.Progress {
        private final String label;

        private LabelReporter(String label) {
            this.label = label;
        }

        @Override
        public void rowWritten(String reportedFile, int rowCount) {
            // The reporter owns the label, not the job.
            System.out.println(label + ": " + reportedFile + " row " + rowCount);
        }
    }
}
```

```mermaid
flowchart TD
    A["Live registry"] -->|Retains| B["Owning reporter"]
    B -->|Holds| C["Export job"]
    C -->|Holds| D["Row buffer"]
    A -->|Instead can retain| E["Detached reporter"]
    E -->|Holds| F["Display label"]
```
1. **Live registry** represents a long-lived component. With the first design it retains **Owning reporter** after the export has finished.
2. **Owning reporter** holds **Export job** because it reads the job’s filename field. **Export job** holds **Row buffer**, so retaining the reporter also retains the buffer.
3. As an alternative, **Live registry** retains **Detached reporter**, which holds **Display label**. That path does not reach the job or its buffer. Other references could still keep the job alive.

A static nested class can still retain a job if you explicitly pass the job to its constructor. A lambda can do the same if its body reads an instance field of the surrounding object. To check whether a design fixes retention, trace the references stored by the callback rather than searching for one keyword. If a callback genuinely needs the full job while registered, remove the registration when the job ends.

Keep thread ownership equally explicit. `Session`’s `rowCount++` reads a value, computes the next one, and writes it back. Two threads can read the same old count and both write the same new count, losing an update. Sharing one session across threads also leaves the order of notifications unspecified by the session’s code. Give each session one calling thread unless you have a requirement to share it. If you do share it, design both the counting and the notification ordering; fixing only the increment doesn’t order the callbacks.

**Key points**
- A callback’s production memory cost includes the objects reachable through it.
- Pass a reporter the data it needs instead of an entire job.
- End long-lived registrations explicitly when their owners finish.
- A nested class declaration does not make mutable fields safe to share across threads.

## What Nested Classes Are NOT

### Not Shared State

A static member class is not a class with one shared instance. Two calls to `new InvoiceExport.FileName(...)` can create objects with different `value` fields. Whether a field is shared across instances depends on whether that field is declared `static`, not whether its class is. Conversely, an inner member class can declare static members in Java 25; that does not turn its instances into static member class instances.

### Not a Way to Reassign Captured Locals

Capturing a local variable is not a way to share a reassignable variable between a method and a callback. If `main()` reassigns `jobLabel`, the anonymous reporter in the example cannot capture that local. The compiler rejects the source rather than guessing whether the reporter should see the earlier or later value.

A captured reference can point to a mutable object. Changing that object’s contents is not the same as reassigning the local. Avoid adding a mutable holder just to bypass the capture rule: it makes the callback’s behavior depend on who changes that holder and when. For state that belongs to a callback, put it on the callback object. For state shared by multiple components, give it an owner and a clear contract.

### Not Another Spelling of a Lambda

An anonymous class declares its own type and introduces a new meaning for `this`. A lambda does not: `this` still refers to the same object it would refer to in the surrounding code. In a static method there is no surrounding `this`. Don’t mechanically convert an anonymous class that uses `this` to a lambda and assume it still refers to the callback.

For `Progress`, a lambda is enough when all you need is formatting. A named local class is useful when the same implementation should be instantiated twice inside one method but is not part of the surrounding class’s design.

```java
package com.example.export;

import java.util.List;

public final class ExportReporters {
    public static InvoiceExport.Progress printing(String label) {
        return (fileName, rowCount) ->
                System.out.println(label + ": " + fileName + " row " + rowCount);
    }

    public static List<InvoiceExport.Progress> consoleReporters() {
        class LabelledReporter implements InvoiceExport.Progress {
            private final String label;

            LabelledReporter(String label) {
                this.label = label;
            }

            @Override
            public void rowWritten(String fileName, int rowCount) {
                System.out.println(label + ": " + fileName + " row " + rowCount);
            }
        }

        return List.of(new LabelledReporter("preview"), new LabelledReporter("archive"));
    }
}
```

`printing()` captures the `label` parameter in a lambda. `consoleReporters()` uses the local class’s name twice, passing a different label to each constructor. The list and its elements can outlive the method. Returning `List<InvoiceExport.Progress>` lets callers invoke `rowWritten` without naming the local implementation class. The name `LabelledReporter` cannot leave the method’s block, but the objects can.

```mermaid
flowchart TD
    A["Need a callback implementation"] -->|Functional interface and no need for callback fields or its own this| B["Lambda"]
    A -->|Short one-off body needing fields or its own this| C["Anonymous class"]
    A -->|Named implementation reused here| D["Local class"]
    A -->|Implementation reused across methods| E["Named member or top-level class"]
```
1. Start at **Need a callback implementation**. Choose **Lambda** for a functional interface when the callback needs neither fields of its own nor `this` to refer to the callback object.
2. Choose **Anonymous class** for a short one-off implementation that benefits from its own fields or its own `this`.
3. Choose **Local class** when a block benefits from a named implementation, such as `LabelledReporter` constructed twice by `consoleReporters()`.
4. Choose **Named member or top-level class** when multiple methods need the implementation. Use a member if it belongs to one enclosing type; use a top-level class if callers are better served by a type with an independent home.

**Key points**
- `static` on a member class removes the enclosing-instance requirement, not per-object state.
- Captured locals must be final or effectively final; mutable data needs an explicit owner.
- A lambda does not introduce a new `this`; an anonymous class does.

## Putting It All Together

The invoice export has three separate design decisions. `FileName` belongs near the exporter but needs only a string, so it is a static member class. `Session` needs a particular exporter and has a distinct row count, so it is an inner member class. `Progress` is the contract that keeps reporting independent of counting. The demo supplies it with an anonymous class; `ExportReporters.printing()` offers the shorter lambda form.

Before choosing the inner class, compare it with a static `Session` that accepts the filename and callback in its constructor. If those values are all it will ever need, the static design exposes a narrower dependency and is easier to hand off. The inner version makes sense when the session is part of an exporter’s operations and is not expected to outlive it. In this example the session’s use of one field makes both designs plausible. Choose based on what the session should be allowed to depend on, not on which declaration saves a line.

```mermaid
flowchart TD
    A["Review a class declaration"] --> B["Choose its scope"]
    B --> C["List the references it needs"]
    C -->|Needs the enclosing object| D["Use an inner class"]
    C -->|Needs only supplied data| E["Use a type without an enclosing object"]
    D --> F["Check who retains the object"]
    E --> F
```
1. At **Review a class declaration**, first **Choose its scope**. Keep an implementation next to its only consumer; give a reusable type a wider home.
2. At **List the references it needs**, distinguish the enclosing object from data you could pass independently. **Use an inner class** if the enclosing object is part of the design. **Use a type without an enclosing object** when supplied data is enough, as with `FileName` and `LabelReporter`.
3. In both cases, **Check who retains the object**. A session used only during an export has a different lifetime from a reporter stored in a live registry. Follow the references past the first object to see what else stays reachable.

That review gives you a practical rule for code changes. If a one-off implementation starts growing, give it a name. If an inner class stops using its owner, make it static or move it out. If a callback crosses a lifetime boundary, pass it the data it actually needs and decide when its registration ends. The declaration should make those decisions visible to the next person who reads it.

**Key points**
- Decide where the type belongs before deciding which instance it needs.
- Keep an inner class when the enclosing object is part of its job.
- Recheck ownership whenever a nested object escapes to a longer-lived component.
