# Serialization and Its Risks

A Java worker applies a discount when it receives a `DiscountCommand`. In the first release, another Java process writes that object to a queue using `ObjectOutputStream`. The worker calls `readObject()`, casts the result, and applies the discount. Both applications ship together, and the round trip works.

Six months later, a second service starts publishing commands. One malformed message keeps getting retried. The team adds a type check after `readObject()`, but that check comes too late to stop Java from building objects or running class-defined code while it reads the stream.

The team separates two jobs. A bounded JSON message carries a version, an order ID, and a discount percentage between services. A small native Java reader remains for old snapshots, but only for files from a controlled directory and only for one expected class.

The practical question is no longer “Can I get this object back?” It is “What can these bytes make my process do before I decide whether to accept them?”

**Serialization turns state into bytes for storage or transport, and deserialization reads those bytes to reconstruct data or objects.**

## Choose What Crosses the Boundary

A **boundary** is where data passes from one component or owner to another. A queue shared by two services is a boundary even if both services run in the same cluster. A file is a boundary across time: the program reading it next month may not be the program that wrote it today.

Java's native serialization format describes an **object graph**: a root object and the objects reachable through its references. By default, it captures non-static, non-`transient` fields declared by serializable classes. It also preserves shared references and cycles for ordinary objects. If two fields point to the same object, a reader can recover a graph in which both fields point to the same reconstructed object, not two equal copies.

That fidelity is useful when a Java program needs to recover a small, controlled snapshot. It's a liability when another service only needs three values. A native stream communicates Java class identity, field layout, and graph structure. A **wire contract**, by contrast, defines which values a consumer accepts and what those values mean. It need not describe how either application stores them in memory.

```mermaid
flowchart LR
    Producer["Discount producer"] --> Snapshot["Private snapshot"]
    Producer --> Message["Versioned message"]
    Snapshot --> Local["Local recovery"]
    Message --> Worker["Discount worker"]
```

1. The **Discount producer** has an order ID and a percentage in memory. It chooses a format based on who will read the bytes and how long they must remain readable.
2. For a **Private snapshot**, it writes native Java state for **Local recovery**. The reader and writer are maintained together, and the reader can restrict what it reconstructs.
3. For a **Versioned message**, it writes a named set of fields. The **Discount worker** understands those fields without loading the producer's Java class.

The **trust boundary** is where you stop assuming that the writer behaved as intended. Queue authentication helps establish who published a message. It does not guarantee that the publisher is bug-free, that its credentials are safe, or that the payload is reasonable. Treat the message as data to validate, not as a request to recreate whatever Java objects it names.

JSON narrows the contract only if you use it that way. Binding a message to one explicit type is different from accepting a class name from the message and asking a library to instantiate that class. The format matters, but so do the choices made by the reader.

**Key points**
- Native serialization preserves object relationships as well as field values.
- A service contract should describe the values the consumer needs, not the producer's Java object graph.
- Authentication identifies the sender; validation determines whether the payload is acceptable.

## Write the Snapshot and the Message

Start with a native snapshot small enough to inspect. `Serializable` is a **marker interface**: it has no methods, but it signals that a class participates in Java's native serialization protocol. A `serialVersionUID` identifies a version of a serializable class. For an ordinary serializable class, a mismatch between the stream's ID and the local class's ID normally causes `InvalidClassException`. An explicit ID makes that decision visible; it does not make incompatible layouts or changed business rules compatible.

```java
package com.example.serialization;

import java.io.InvalidObjectException;
import java.io.ObjectInputStream;
import java.io.Serial;
import java.io.Serializable;

public final class DiscountSnapshot implements Serializable {

    @Serial
    private static final long serialVersionUID = 1L;

    private long orderId;
    private int percent;

    public DiscountSnapshot(long orderId, int percent) {
        if (!isValid(orderId, percent)) {
            throw new IllegalArgumentException("Invalid discount");
        }
        this.orderId = orderId;
        this.percent = percent;
    }

    public long orderId() {
        return orderId;
    }

    public int percent() {
        return percent;
    }

    @Serial
    private void readObject(ObjectInputStream input)
            throws java.io.IOException, ClassNotFoundException {
        input.defaultReadObject(); // Restores fields without calling this constructor.
        if (!isValid(orderId, percent)) {
            throw new InvalidObjectException("Invalid discount snapshot");
        }
    }

    private static boolean isValid(long orderId, int percent) {
        return orderId > 0 && percent >= 1 && percent <= 30;
    }
}
```

An **invariant** is a rule that must hold for every usable instance. The constructor enforces two invariants for callers using `new`: a positive order ID and a discount from 1 to 30 percent. Native deserialization of this ordinary class takes a different path, so its private `readObject` hook checks the same rules after restoring the fields. `@Serial` marks declarations meant for the serialization protocol; it is not what causes the hook to run.

```java
package com.example.serialization;

import java.io.IOException;
import java.io.ObjectOutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;

public final class SnapshotWriter {

    private SnapshotWriter() {
    }

    public static void writeNew(Path path, DiscountSnapshot snapshot) throws IOException {
        try (var file = Files.newOutputStream(
                     path, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
             var output = new ObjectOutputStream(file)) {
            output.writeObject(snapshot); // Writes Java class information and state.
        }
    }
}
```

`CREATE_NEW` avoids overwriting an existing file, but it does not make the write atomic. If the process stops partway through, the new file can be incomplete. Treat this as a writer for a new file, not as a crash-safe publication protocol.

For the queue, use a record with three named fields: the version, the order ID, and the discount percentage. A **record** is a Java type that declares its data components in its header; its canonical constructor takes those components as arguments. This example uses Jackson 3's `JsonMapper` with no polymorphic type configuration. **Polymorphic type selection** means choosing a concrete Java type at read time based on information in the payload; this contract doesn't need it.

```java
package com.example.serialization;

public record DiscountMessage(int version, long orderId, int percent) {

    public DiscountMessage {
        if (version != 1 || orderId <= 0 || percent < 1 || percent > 30) {
            throw new IllegalArgumentException("Invalid discount message");
        }
    }
}
```

```java
package com.example.serialization;

import java.util.Objects;

import tools.jackson.core.StreamReadFeature;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.json.JsonMapper;

public final class DiscountMessageCodec {

    private static final int MAX_MESSAGE_BYTES = 4_096;

    private final JsonMapper mapper = JsonMapper.builder()
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .build();

    public byte[] encode(DiscountMessage message) {
        return mapper.writeValueAsBytes(Objects.requireNonNull(message));
    }

    public DiscountMessage decode(byte[] payload) {
        Objects.requireNonNull(payload, "payload");
        if (payload.length == 0 || payload.length > MAX_MESSAGE_BYTES) {
            throw new IllegalArgumentException("Invalid message length");
        }

        return Objects.requireNonNull(
                mapper.readValue(payload, DiscountMessage.class), // The reader chooses the type.
                "Expected a discount message, not JSON null");
    }
}
```

For `new DiscountMessage(1, 42, 15)`, the wire data has this shape:

```json
{"version":1,"orderId":42,"percent":15}
```

The codec rejects unknown properties, duplicate field names, and trailing JSON values. Those are explicit contract choices. Rejecting unknown fields catches misspellings but also means a producer cannot add a field without coordinating with older consumers. The constructor checks the Java values it receives; it does not by itself enforce exact JSON token types. If the contract must reject, for example, a quoted number, configure and test that coercion rule separately. **Coercion** is a parser or mapper's conversion from one input type to another.

```mermaid
flowchart LR
    Record["DiscountMessage"] --> Encode["Encode"]
    Encode --> Bytes["JSON bytes"]
    Bytes --> Limit{"Within byte limit?"}
    Limit -->|yes| Decode["Decode fixed type"]
    Limit -->|no| Reject["Reject length"]
    Decode --> Check["Canonical constructor"]
```

1. **DiscountMessage** holds the values the producer intends to publish. Its canonical constructor already checked them when the producer created it.
2. **Encode** writes the named fields as **JSON bytes**. It doesn't write instructions for choosing a Java class.
3. **Within byte limit?** checks the received array before parsing. If the size is outside the allowed range, **Reject length** stops processing.
4. Otherwise, **Decode fixed type** parses the message and binds it to `DiscountMessage`. The **Canonical constructor** checks the version and business values for the newly read instance. Malformed JSON can fail before the constructor is reached.

**Key points**
- An ordinary serializable class needs a read-side check for invariants enforced by its constructor.
- `serialVersionUID` controls a compatibility check; it does not migrate stored data.
- A fixed JSON target type, parser rules, and business validation solve different problems.

## Under the Hood

The line `output.writeObject(snapshot)` starts from a live reference. The line `input.readObject()` starts from bytes, before your program has a typed result to inspect. That difference explains both the usefulness and the risk of the native format.

The JVM loads the class as usual. Creating an `ObjectOutputStream` or `ObjectInputStream` sets up state for one stream, not for the application as a whole. The output constructor writes a stream header. The input constructor reads and checks that header. On an input that waits for bytes, even construction can block. There is no background serialization thread: these operations run on the thread that calls them.

### Writing: From Reference to Bytes

`ObjectOutputStream.writeObject` determines what kind of value it has. For the ordinary `DiscountSnapshot`, it uses an `ObjectStreamClass`, the runtime description of a serializable class. The stream's class description includes information such as the class name, its `serialVersionUID`, and its serializable fields. The snapshot has no custom write hook, so the stream writes its default field data.

While writing, the stream keeps a **handle table**: a mapping from objects already encountered to short stream identifiers. A repeated reference can be encoded as a handle instead of a second copy. If an object points back to an object already being written, that handle gives the writer a way to describe the cycle without following it forever.

This state lasts across `writeObject` calls on the same stream. If you write an object, mutate it, and write that same reference again, the second call can send only a reference to the first stream entry. It does not necessarily send the new field values. The handle table also retains references, so a long-lived stream that keeps writing distinct objects can grow in memory.

### Reading: From Bytes to an Instance

When `ObjectInputStream.readObject()` reaches an ordinary object, it reads the stream's description and resolves the corresponding local class through `resolveClass`. The stream carries class descriptions, not executable class files: the code that can run comes from classes available to the reader. Resolution is not the same as permission to use a type. A stream-specific `ObjectInputFilter`, if installed, participates in checks as the graph is read.

```mermaid
sequenceDiagram
    participant C as Caller
    participant I as Input
    participant F as Filter
    participant S as Snapshot
    C->>I: readObject
    I->>F: Check class and limits
    F-->>I: ALLOWED
    I->>S: Invoke readObject hook
    S->>I: defaultReadObject
    I-->>S: Restore field values
    S->>S: Check discount rules
    S-->>I: Hook returns
    I-->>C: Return root object
```

1. **Caller** invokes `readObject` on **Input**, the `ObjectInputStream`. **Input** reads the stream data and resolves the local class. This diagram shows the successful path for one ordinary snapshot.
2. **Input** asks **Filter**, the configured `ObjectInputFilter`, about the resolved class and the stream metrics available at that check. **Filter** returns `ALLOWED`; a rejection would stop the read instead.
3. **Input** prepares **Snapshot**, registers its stream handle, and invokes its private `readObject` hook. The handle lets later references point to the same instance, including references encountered before that instance is fully restored.
4. **Snapshot** calls `defaultReadObject` on **Input**. **Input** restores the serialized fields, and **Snapshot** checks its order ID and discount.
5. The hook in **Snapshot** returns to **Input**. Only after **Input** finishes the root read does it return that object to **Caller**, where a cast or `instanceof` check can run.

The allocation step has an unusual constructor rule. For ordinary `Serializable` classes, Java does not run the constructors or field initializers of the serializable portion of the hierarchy. It runs the accessible no-argument constructor of the first non-serializable superclass. For `DiscountSnapshot`, that superclass is `Object`. The stream then restores field data; a `transient` instance field not otherwise initialized or restored has its default value.

The stream may reconstruct more than the root before returning. If a field holds another object, reading that field can resolve a different class and run that class's own read logic. Checking the final root type does not undo work performed during that traversal. That is why a narrow root type is useful but cannot substitute for a filter on the whole read.

A serializable record is a specific exception to the constructor rule. Native deserialization reads its components and invokes its canonical constructor. That protects rules checked by that constructor, but component values can require deserialization before the constructor runs. Turning a class into a record is not a way to make native streams safe for untrusted input.

### See It Yourself

In a debugger, put breakpoints in `DiscountSnapshot`'s constructor and its private `readObject` hook. Construct `new DiscountSnapshot(42, 15)`, write it with `SnapshotWriter.writeNew`, then read it with the restricted reader in the next section. The public constructor stops during creation, not recovery. During recovery, step over `input.defaultReadObject()` and inspect `orderId` and `percent` before the hook checks them. Then step out and watch the reader's root type check run after the hook has returned.

**Key points**
- `ObjectStreamClass` describes a class; stream handles preserve object identity.
- The caller's thread performs deserialization, including callbacks and reads from the underlying input.
- Filters participate during reconstruction; a cast checks the result after reconstruction.

## Keep Legacy Reads Small and Bounded

Consider a consumer that receives a message body as a byte array and tries to enforce a root type with a cast. This is the wrong boundary:

```java
package com.example.serialization;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.ObjectInputStream;

public final class UnfilteredDiscountReader {

    private UnfilteredDiscountReader() {
    }

    public static DiscountSnapshot read(byte[] payload)
            throws IOException, ClassNotFoundException {
        try (var input = new ObjectInputStream(new ByteArrayInputStream(payload))) {
            return (DiscountSnapshot) input.readObject(); // Too late to guard reconstruction.
        }
    }
}
```

For a legacy reader, an **allowlist** is an explicit list of types that may participate in reconstruction. `ObjectInputFilter` can check types and see metrics such as reference count, depth, array length, and bytes consumed at filter callbacks. Those metrics are useful, but the filter is not called for every byte or every kind of value. In particular, it does not get class checks for primitives or strings encoded directly in the stream. Use a separate input limit as well.

The restricted reader below opens a path already chosen by the application from its controlled snapshot directory. It reads no more than 4,097 bytes so it can reject an oversized file without first loading the entire file. `DiscountSnapshot` contains only primitive fields, so the filter does not need arrays, collections, or additional application classes. The small limits reflect that specific format; don't copy them into a reader with a different graph.

```java
package com.example.serialization;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InvalidObjectException;
import java.io.ObjectInputFilter;
import java.io.ObjectInputStream;
import java.nio.file.Files;
import java.nio.file.Path;

public final class RestrictedDiscountReader {

    private static final int MAX_SNAPSHOT_BYTES = 4_096;

    private RestrictedDiscountReader() {
    }

    public static DiscountSnapshot read(Path path)
            throws IOException, ClassNotFoundException {
        byte[] bytes;
        try (var file = Files.newInputStream(path)) {
            bytes = file.readNBytes(MAX_SNAPSHOT_BYTES + 1);
        }
        if (bytes.length == 0 || bytes.length > MAX_SNAPSHOT_BYTES) {
            throw new InvalidObjectException("Invalid snapshot length");
        }

        try (var input = new ObjectInputStream(new ByteArrayInputStream(bytes))) {
            input.setObjectInputFilter(RestrictedDiscountReader::check); // Before readObject.
            Object root = input.readObject();
            if (!(root instanceof DiscountSnapshot snapshot)) {
                throw new InvalidObjectException("Expected a discount snapshot");
            }
            return snapshot;
        }
    }

    private static ObjectInputFilter.Status check(ObjectInputFilter.FilterInfo info) {
        if (info.depth() > 4 || info.references() > 16
                || info.streamBytes() > MAX_SNAPSHOT_BYTES || info.arrayLength() >= 0) {
            return ObjectInputFilter.Status.REJECTED;
        }

        Class<?> type = info.serialClass();
        if (type == null) {
            return ObjectInputFilter.Status.UNDECIDED;
        }
        return type == DiscountSnapshot.class
                ? ObjectInputFilter.Status.ALLOWED
                : ObjectInputFilter.Status.REJECTED;
    }
}
```

`UNDECIDED` means this callback did not give the filter a class to decide on. The filter still checks metrics first. An `ALLOWED` decision for one class does not approve the rest of the stream; subsequent checks still happen. The final root check rejects values such as a string or `null` that don't require the normal class check. This is a single-root reader, not a verifier that every byte in the file was consumed.

```mermaid
flowchart TD
    File["Controlled file"] --> Size{"Within byte limit?"}
    Size -->|no| Reject["Reject snapshot"]
    Size -->|yes| Read["Filtered readObject"]
    Read -->|read fails| Reject
    Read -->|read succeeds| Root{"DiscountSnapshot root?"}
    Root -->|no| Reject
    Root -->|yes| Return["Return snapshot"]
```

1. The **Controlled file** is opened from a location the application owns. **Within byte limit?** tests the bounded read result; an empty or oversized file goes to **Reject snapshot**.
2. A file within the limit reaches **Filtered readObject**. The filter checks permitted classes and graph metrics; the snapshot's read hook checks its fields. A failure in either check, or a malformed stream, goes to **Reject snapshot**.
3. After a successful read, **DiscountSnapshot root?** checks the result. An unexpected value goes to **Reject snapshot**. An expected value goes to **Return snapshot** for local recovery.

In production, apply the byte limit where the bytes arrive. The JSON codec checks a `byte[]` that has already been allocated. For an HTTP body, stop reading at your cap rather than buffering the whole request and then checking it. If the transport compresses messages, also cap the decompressed size. A compact input can otherwise consume much more heap than the wire count suggests.

A per-message cap does not cap the whole process. If hundreds of consumers each hold a payload and parser state, allocations add up. A read deadline limits how long a slow sender can occupy work; a concurrency limit caps simultaneous work. Neither helps if a permanently invalid message is immediately requeued forever. Route non-retryable failures to a quarantine destination, which is a place to retain or inspect rejected messages outside the normal retry loop. Track reason codes such as `oversize`, `malformed`, and `unsupported_version` without routinely logging raw payloads.

Native streams have their own lifetime cost. If you must reuse one for independent snapshots, call `reset()` between completed writes to clear the writer's remembered objects and write a marker that clears the reader's corresponding state. This trades repeated class and object data for bounded history and fresh values. Separate files or explicitly framed messages are often simpler. **Framing** means recording where each payload starts and ends so one read does not depend on another payload's state.

**Key points**
- A cast is a result check, not a guard against deserialization work.
- Pair a narrow native filter with input bounds, a root check, and a controlled source.
- Bound aggregate work too: bytes, time, concurrency, and retries all matter.

## What Serialization Is NOT

```mermaid
flowchart LR
    Protect["Protect storage or transport"] -. protects .-> Bytes["Serialized bytes"]
    Bytes --> Check["Read and validate"]
    Version["Manage format versions"] -. guides .-> Check
    Check -->|valid business request| Authorize["Authorize the action"]
```

1. **Serialized bytes** are a representation. **Read and validate** determines whether they can be parsed and whether the resulting values belong to the supported contract.
2. If privacy is needed, **Protect storage or transport** is a separate job. Reading a valid payload does not tell you how securely it was stored or transmitted.
3. If data has a long lifetime, **Manage format versions** separately. A successful read today does not promise that the next release will agree with tomorrow's interpretation of the fields.
4. If the payload requests a business action, **Authorize the action** separately. A structurally valid discount doesn't tell you whether the sender may discount that order.

### Not Encryption

A binary format is not a confidentiality control. Java's native bytes are harder to read in a text editor than JSON, but that does not keep an authorized reader, a compromised process, or someone with a copy of the file from examining the data. A `transient` field is omitted by default serialization; it does not erase any copy of that value that was already written, nor stop custom code from writing it. Put only necessary values in the contract and protect the storage or transport separately.

### Not a Schema Migration

A **schema** describes what fields exist and how they are interpreted. A **migration** translates data from one supported schema into another. Keeping `serialVersionUID` unchanged does neither. For example, adding an ordinary field can cause old snapshots to restore that field to its default value. If the new field is `boolean approved`, its default is `false`. That might be exactly the intended migration, or it might quietly stop old commands from being recovered. Make the choice explicit and test with bytes from the previous release.

Nor is a `version` field a migration on its own. It gives a consumer something to decide on. The JSON codec in this lesson accepts only version 1. A breaking change needs a reader that can distinguish the supported formats, a coordinated producer rollout, or a separate message route. Silently interpreting an old value under new rules is the failure to avoid.

### Not Authorization or Replay Protection

**Authorization** decides whether an identified caller is permitted to act on a particular resource. **Replay** is the delivery of a previously valid request again. The message `{"version":1,"orderId":42,"percent":15}` can parse correctly and still come from a caller that cannot change order `42`. It can also be a duplicate of a command that already succeeded. Use a caller identity established by the transport, then check the resource and the business operation. If duplicate delivery is possible, design the action so repeated handling does not apply the discount twice.

**Key points**
- Serialization provides representation, not confidentiality or integrity.
- Format compatibility is not the same as preserving the meaning of old data.
- Valid, authenticated messages can still be unauthorized or duplicated.

## Putting It All Together

Suppose you own the worker and need to migrate without dropping existing recovery files. Name the two inputs explicitly: versioned queue messages and local native snapshots. Give them separate entry points. Do not guess the format by trying JSON first and falling back to `ObjectInputStream` on failure. A parser error should not select a more permissive read path.

The service layer can make the distinction visible. The following interfaces keep the lesson focused on the reader: the application supplies the policy that checks a publisher and the writer that sets an order's discount. Setting the percentage is an assignment, not an instruction to subtract it from the current price on every delivery.

```java
package com.example.serialization;

import java.util.Objects;

public final class DiscountWorker {

    public interface DiscountPolicy {
        boolean maySetDiscount(String publisher, long orderId, int percent);
    }

    public interface DiscountStore {
        void setDiscountPercent(long orderId, int percent);
    }

    private final DiscountMessageCodec codec;
    private final DiscountPolicy policy;
    private final DiscountStore store;

    public DiscountWorker(DiscountMessageCodec codec, DiscountPolicy policy, DiscountStore store) {
        this.codec = Objects.requireNonNull(codec);
        this.policy = Objects.requireNonNull(policy);
        this.store = Objects.requireNonNull(store);
    }

    public void handle(String authenticatedPublisher, byte[] payload) {
        Objects.requireNonNull(authenticatedPublisher, "authenticatedPublisher");
        DiscountMessage message = codec.decode(payload);
        if (!policy.maySetDiscount(authenticatedPublisher, message.orderId(), message.percent())) {
            throw new SecurityException("Publisher may not set this discount");
        }
        store.setDiscountPercent(message.orderId(), message.percent()); // Assign, don't subtract.
    }
}
```

Repeatedly assigning `15` leaves the percentage at `15` if nothing else changes. It is not enough if a delayed duplicate can arrive after a newer command set the rate to `20`. To prevent reapplying a processed command, record its stable command ID atomically with the update. To reject stale commands even if they have never been processed, check an expected order revision atomically with the update. That's a guarantee the storage code must enforce; no serialization format provides it.

```mermaid
flowchart LR
    Input["Named input"] -->|queue| Codec["JSON codec"]
    Input -->|local recovery| Reader["Restricted reader"]
    Codec --> Policy{"Policy permits?"}
    Policy -->|yes| Store["Set discount"]
    Policy -->|no| Deny["Deny action"]
    Reader --> Recovery["Recover local state"]
```

1. **Named input** distinguishes the queue route from the local recovery route before choosing a reader.
2. On the queue route, **JSON codec** caps and validates the payload. A decoding failure stops the request; a valid message reaches **Policy permits?**, which checks the authenticated publisher against the order and requested discount.
3. If **Policy permits?** answers yes, **Set discount** assigns the rate. If it answers no, **Deny action** stops the request without writing.
4. On the local recovery route, **Restricted reader** checks a controlled file, the stream, and its root object. Only a successful read reaches **Recover local state**. A recovery failure is not rerouted to the queue handler.

Test the boundaries with fixtures: saved byte sequences that stand for specific past or malformed inputs. Keep one valid snapshot from the previous release, an oversized file, and a native stream whose root is a string. For JSON, keep an accepted version 1 message, an unsupported version, and a duplicate field. Verify the policy denial case leaves the store untouched. These checks tell you more than a same-version round trip, which mainly proves the writer and reader agree with themselves.

Retire native reads when you no longer need them. If a migration tool must convert old snapshots, have it use the same restricted reader and write the new explicit format. Preserve enough information to spot and investigate a failed conversion, rather than silently filling in values that matter to the business. The end state is a worker that reads data according to an owned contract, not one that trusts an input to describe the Java objects it should build.

**Key points**
- Choose the reader from a known route or file source, never from a parse failure.
- Test rejection, previous-release bytes, and missing authorization alongside successful reads.
- Keep native serialization only where controlled recovery actually needs it.
