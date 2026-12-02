# Users and Permissions

You deploy a Java service called `orders` to a Linux server. From your shell, the application starts and reads `/etc/orders/app.properties`. When the service starts under its own account, the same Java code throws `AccessDeniedException`. The file is there, and you can read it. Why can't the service?

The difference is who opens the file. Your shell runs commands as your login account. The service runs as `orders`, a separate account with its own identity and group memberships. Linux checks the identity of the running program, not the name of the person who deployed it.

Someone suggests `chmod 777` on the configuration directory. That command grants everyone read, write, and search permissions on the directory itself. It might get the service past that directory, but it won't fix a restriction on the file inside. It also gives unrelated accounts the ability to change directory entries.

Instead, you give the service enough access to reach and read its configuration. You give it a separate directory for the data it must write. On the next deploy, the service can start and save its state, but it still cannot replace its own configuration.

**Linux file permissions are rules attached to files and directories that the kernel checks against a running program's user and group identities to decide whether to allow an operation.**

## Start With Who Needs Access

An **account** is a named identity such as `orders`. Linux represents it with a numeric **user ID**, or UID. A **group** is another named identity that can be shared by several accounts; it has a numeric **group ID**, or GID. An account has a primary group and may belong to additional groups. A **process** is a running instance of a program. Its **credentials** include the user and group IDs Linux uses when checking access.

A file or directory has one owner UID and one owning GID. It also has a **mode**, which contains the ordinary read, write, and execute permission bits. The bits come in three sets: **owner**, **group**, and **other**. For an ordinary permission check, Linux uses the owner set if the process matches the owner. Otherwise, it uses the group set if the process matches the owning group. Otherwise, it uses the other set. It does not combine these sets or try the next one if the selected set denies access.

The meaning of each bit depends on what it protects. On a regular file, read (`r`) lets you read its contents, write (`w`) lets you modify them, and execute (`x`) lets Linux try to run the file as a program. On a directory, read lets you list entry names, write lets you change entries subject to other checks, and execute means **search**: you can look up a name inside the directory. Changing directory entries normally needs both write and search. Reading a file by a known path requires search on the directories leading to it, even when you don't need to list them.

For `orders`, separate configuration from state. The administrator account, `root`, owns the configuration. The `orders` group can read it. The service owns its state directory because it needs to create and update files there. That gives the service **least privilege**: enough access to do its job, without access it doesn't need.

```mermaid
flowchart LR
    P["orders process"] --> C["Configuration directory: search"]
    C --> F["Configuration file: read"]
    P --> S["State directory: write and search"]
    S --> T["State file: create or update"]
```
1. The `orders process` starts with the credentials assigned to the service, not those of the developer who deployed it.
2. The `orders process` needs search on the `Configuration directory` to look up a known filename. It does not need to list that directory.
3. From the `Configuration directory`, the process reaches the `Configuration file`. The file's read bit lets it load the contents; the directory's search bit alone would not.
4. The `orders process` takes a separate path to the `State directory`, where write and search let it create entries or replace them as needed.
5. The `State directory` lets the process create a `State file`. To modify an existing file in place, the process also needs write permission on that file.

Before changing a mode, ask three questions: Which account runs the operation? Does it need to read contents, modify contents, or change a directory entry? Which directories must it search to get there? Those questions are more useful than memorizing a mode and applying it everywhere.

**Key points**
- Linux checks the credentials of the process that performs the operation.
- Owner, group, and other are alternatives, not permissions to add together.
- Directory search lets a process reach a known name; file read lets it read the contents.

## Set Up and Check the Service

Use a disposable Linux machine for this exercise. The commands assume an account named `orders` that belongs to a group also named `orders`, administrator access through `sudo`, and fresh `/etc/orders` and `/var/lib/orders` paths. `sudo` runs a command under another account when local policy allows it. Running `sudo -u orders id` checks the identity and groups used for that test command; it does not inspect an already running service.

```bash
id
sudo -u orders id
```

`chown` changes ownership and `chmod` changes the mode. Decide ownership first, because it determines which set of bits a process gets. For this exercise, set the two directories explicitly rather than relying on defaults inherited from the shell.

```bash
sudo mkdir /etc/orders /var/lib/orders
sudo chown root:orders /etc/orders
sudo chown orders:orders /var/lib/orders

sudo chmod 00710 /etc/orders       # The group can search, but cannot list or write.
sudo chmod 00700 /var/lib/orders   # Only the owner gets ordinary access.
```

A numeric mode uses octal, a base-eight notation. Read, write, and execute have values `4`, `2`, and `1`. Add the values within each set to get one digit. The last three digits represent owner, group, and other in that order. The digit before those three is zero because neither target mode has special bits set. The extra leading zero in these GNU `chmod` commands explicitly clears directory set-user-ID and set-group-ID bits that a four-digit operand can preserve. For `/etc/orders`, `0710` means owner `rwx`, group `--x`, other `---`. For the state directory, `0700` means owner `rwx` and no access for group or other.

Create a harmless configuration file and assign it mode `0640`: owner read and write, group read, other no access. In production, don't put credentials in a shell command or create a secret at a permissive mode and tighten it afterward. This example writes only a feature setting.

```bash
printf '%s\n' 'orders.region=west' | sudo tee /etc/orders/app.properties >/dev/null
sudo chown root:orders /etc/orders/app.properties
sudo chmod 0640 /etc/orders/app.properties  # The service group can read, not write.

sudo stat -c '%A %a %U:%G %n' \
  /etc/orders /etc/orders/app.properties /var/lib/orders
```

The pipe sends the example setting to `tee`, the command that opens the destination file. Here, `tee` runs through `sudo`; the file open does not depend on your unprivileged shell having write access to `/etc/orders`. `stat` reports metadata: `%A` shows the file type and symbolic permissions, `%a` the numeric mode, `%U:%G` the owner and group names, and `%n` the path. Use it on both the file and its parent. The file can be correctly set to `0640` and still be unreachable through a directory missing search permission.

```mermaid
flowchart TD
    A["Check orders identity"] --> B["Set owner and group"]
    B --> C["Set mode per path"]
    C --> D["Inspect with stat"]
    D --> E["Run as orders"]
    E -->|Read succeeds| F["Check intended writes"]
    E -->|Read denied| G["Inspect directory search and file read"]
```
1. `Check orders identity` uses `id` to confirm that the test runs as `orders` with the expected group membership.
2. `Set owner and group` makes `root` own the configuration and `orders` own the state directory.
3. `Set mode per path` assigns different permissions to the directory, the configuration file, and the state location because they serve different purposes.
4. `Inspect with stat` verifies what was actually set. It catches mistakes such as changing the file but leaving the wrong owning group on its directory.
5. `Run as orders` exercises the same account that needs access. A successful test as `root` would not tell you whether `orders` has it.
6. If the read succeeds, `Check intended writes`: the state write should succeed, and opening the configuration for writing should fail.
7. If the read is denied, `Inspect directory search and file read`: the service needs both, and changing one cannot substitute for the other.

Use a small Java program to check the application behavior. A **path** names a filesystem location. `Path.of` constructs that name in Java; it does not open the location. The `Files` calls perform the I/O, so those are where an access failure can become an exception. Save this source as `OrdersPermissions.java`.

```java
package com.example.orders;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Properties;

public final class OrdersPermissions {

    public static void main(String[] args) throws IOException {
        Path config = Path.of("/etc/orders/app.properties");
        Path state = Path.of("/var/lib/orders/startup.txt");

        Properties settings = new Properties();
        try (var reader = Files.newBufferedReader(config)) { // Opens as the service account.
            settings.load(reader);
        }

        String region = settings.getProperty("orders.region", "unknown");
        Files.writeString(state, "started in region " + region + System.lineSeparator());
        System.out.println("Wrote startup state for region " + region);
    }
}
```

Run the sample with Java 25 on the test machine. The account running `javac` needs to read the source. To run the compiled program, `orders` needs to be able to search the directories leading to the compiled class and read the class file. If your home directory is private, use a disposable, searchable lab directory rather than opening up your home.

```bash
javac -d out OrdersPermissions.java
sudo -u orders java -cp "$PWD/out" com.example.orders.OrdersPermissions
sudo -u orders cat /var/lib/orders/startup.txt
```

The Java process prints `Wrote startup state for region west`, and the state file contains `started in region west`. To test the intended denial, ask the shell to open the configuration for append without writing any bytes. Run this only against the lab file. The shell should report a permission error and return a nonzero status.

```bash
sudo -u orders sh -c ': >> /etc/orders/app.properties'  # Opens for append; should fail.
```

The redirection is inside the command passed to the shell that runs as `orders`. If you put it outside the quotes, your current shell would try to open the file before `sudo` had any effect. That would test the wrong identity.

**Key points**
- Choose ownership before translating the access rules into numeric modes.
- Use different modes for files and directories rather than applying one mode to both.
- Test as the service account, and verify the write that must fail as well as the one that must succeed.

## Under the Hood

At setup time, `chown` and `chmod` ask the kernel to change metadata on a filesystem object. Linux represents that metadata in memory with an **inode**, which contains information such as the owner, group, mode, and file type. A directory entry associates a name with an object. The name `app.properties` lets Linux find the inode; the name itself does not grant access.

At service start, the launcher establishes the credentials for the process that will run Java. These include the IDs used for filesystem access and the list of supplementary groups. On a normal service launch, the filesystem user and group IDs match the corresponding effective IDs, the IDs that ordinarily govern the process's access. Linux stores the credentials with the running task. It does not consult the account database for group names every time a file is opened. That is why editing group membership does not fix a process that is already running with its old groups.

At run time, the Java application calls `Files.newBufferedReader(config)`. `java.nio.file.Files` uses the path's `FileSystemProvider`, the Java component that handles operations for that filesystem. For a local Linux path, the provider opens the file through native code. A **system call** is the point where code running in the process asks the kernel to perform an operation. The sequence below shows a successful open and read of the sample configuration, with the steps for access checking grouped by purpose.

```mermaid
sequenceDiagram
    participant J as Java app
    participant N as Files and Java I/O
    participant P as File provider
    participant V as Linux VFS
    participant M as Inode metadata
    J->>N: Files.newBufferedReader(config)
    N->>P: Open an input stream
    P->>V: Open absolute path for read
    loop For each directory traversed
        V->>M: Consult directory metadata
        M-->>V: Directory mode and ownership
        V->>V: Check search before looking up the next name
    end
    V->>M: Consult final file metadata
    M-->>V: File mode and ownership
    V->>V: Check read access to the final file
    V-->>P: Open file descriptor
    P-->>N: Input stream backed by the descriptor
    N-->>J: Buffered reader
    J->>N: Read configuration via Properties.load
    N->>V: Read from descriptor when more bytes are needed
    V-->>N: File bytes
    N-->>J: Decoded characters
```
1. The `Java app` calls `Files.newBufferedReader(config)`. Constructing the path did not trigger a permission check.
2. `Files` asks the path's `File provider` for an input stream.
3. The provider uses native code to request an open. The **virtual filesystem**, or VFS, is the kernel layer that provides common file operations across different filesystems.
4. As the `Linux VFS` walks the path, it checks search permission on each directory before looking up the next name. For the ordinary mode check, it uses the directory's mode and ownership together with the calling task's credentials.
5. At the final file, the `Linux VFS` uses the file's mode and ownership and the caller's credentials to check the requested read access. Reaching the file and opening it for reading are separate decisions.
6. On success, the open system call returns a **file descriptor**, a small integer identifying an entry in the process's descriptor table.
7. The `File provider` returns an input stream backed by that open descriptor.
8. `Files` wraps the stream in a decoding reader and a `BufferedReader`, then returns the buffered reader to the `Java app`.
9. `Properties.load` reads configuration text from the reader.
10. When more bytes are needed, Java's underlying file code reads from the descriptor without resolving the pathname again.
11. The kernel supplies file bytes. They may already be cached in memory, so a successful read does not always require a physical disk operation.
12. The reader decodes the bytes into characters for `Properties.load` to parse.

For `/etc/orders/app.properties`, Linux starts at the process's filesystem root and works through `/`, `/etc`, and `/etc/orders`. At `/etc/orders`, `orders` is not the owner, but it matches the owning group and gets search permission from `0710`. At `app.properties`, the same group match grants read permission from `0640`. A request to open that file for writing fails because the group set has no write bit. This assumes the earlier directories are searchable and no additional policy blocks the operation.

Linux can cache name lookups and inode metadata, but a cached name does not turn off the access check for a new open. The call runs in the context of the Java thread that requests it. That thread can wait if lookup or I/O needs work from storage. This is one reason not to open and parse the same static configuration on every request: even when permission checks succeed, repeating the operation adds work to the request path.

If the open fails with `EACCES`, the Linux error for permission denied, Java's local file provider normally reports `AccessDeniedException` for that path. This exception does not by itself identify which directory or file check failed. A successful open is also not a promise about future opens: if an administrator removes read permission afterward, a new open may fail while an already open descriptor remains usable under ordinary file-mode checks. The sample uses a try-with-resources block to close its reader as soon as loading finishes.

### See It Yourself

On a Linux lab machine with `strace` and `namei` installed, compare metadata inspection with a trace of the actual open. `namei -l` shows the ownership and mode along a path. Run it as an administrator so it can display components even when the service cannot reach them. `strace` shows system calls and their results; run the test command as `orders`, since that's the identity under investigation.

```bash
sudo namei -l /etc/orders/app.properties
sudo -u orders strace -e trace=%file cat /etc/orders/app.properties
```

Find the open call that names `app.properties`. The `%file` filter also shows other pathname-related calls. Now remove group search from the configuration directory, repeat the trace, and restore the original mode. This changes only the disposable lab directory.

```bash
sudo chmod 0700 /etc/orders  # Remove group search without changing the file.
sudo -u orders strace -e trace=%file cat /etc/orders/app.properties
sudo chmod 0710 /etc/orders
```

Look for `EACCES` on the attempted open of `app.properties`. The file is still `0640`; the kernel never reaches a successful file open because `orders` cannot search the parent. `strace` shows the failed request, and `namei` helps you locate the component that explains it.

**Key points**
- The launcher establishes process credentials; the kernel uses them at file access time.
- Opening a path checks directory search and then the requested access to the final file.
- Trace the failing operation and inspect every path component before changing permissions.

## Avoid Production Permission Traps

A deploy can fail on a permission problem even when the previous instance worked. The previous instance may have held an open file descriptor, inherited different groups, or read an older file that had the expected owner. The new instance walks the current path and opens the current file with its own credentials. Inspect the failing instance, not just the last known good one.

```mermaid
flowchart TD
    A["Access fails after deploy"] --> B["Check running process credentials"]
    B -->|Filesystem UID, GID, or supplementary groups differ| C["Correct launch setup and restart"]
    B -->|Filesystem UID, GID, and supplementary groups match| D["Inspect each path component"]
    D -->|Ownership or mode blocks access| E["Fix the specific path"]
    D -->|Basic modes allow access| F["Check extra policy and service view"]
```
1. `Access fails after deploy` means the new process cannot perform a particular operation. Identify that operation and the path it reports.
2. `Check running process credentials` means comparing its filesystem UID, filesystem GID, and supplementary groups with the intended service credentials. A fresh shell test is not a substitute for inspecting the running process.
3. If any of those credentials differ, `Correct launch setup and restart`. Verify the credentials of the new process.
4. If those credentials match, `Inspect each path component`: check search on parents and the access required on the file or target directory.
5. If `Ownership or mode blocks access`, `Fix the specific path`. Correct the owner, owning group, or mode that caused the denial. Apply the same fix in the deploy procedure.
6. If `Basic modes allow access`, `Check extra policy and service view`. The service may face additional access rules, see a different filesystem, or have a path mounted read-only.

### Check the running process, not just the account

Linux exposes process information under `/proc`. Replace `12345` with the service's process ID, the number Linux uses to identify a running process. The `Uid` and `Gid` lines show real, effective, saved, and filesystem IDs in that order. For path access, focus here on the last column and on `Groups`, which lists supplementary group IDs.

```bash
service_pid=12345
sudo awk '/^(Uid|Gid|Groups):/ { print }' "/proc/$service_pid/status"
sudo -u orders id
```

If the account test shows a group that the running process lacks, the fix belongs in account membership or service launch configuration. Restart through the normal deploy procedure after correcting it. That restart has a cost: on a busy service, replacing all instances at once can interrupt traffic. Replace instances using your usual rollout strategy and verify that a fresh instance can read configuration and write state before replacing the rest.

### Fix one path, not the whole tree

Recursive mode changes apply to a directory and its descendants. They are a poor fit when the tree contains objects with different roles. Setting `777` recursively makes regular files executable, can expose configuration contents, and can let unrelated local accounts replace entries in writable directories. Later, you may not know what the original modes were.

```bash
# Wrong: grants broad access and erases distinctions between files and directories.
# sudo chmod -R 777 /etc/orders

sudo chown root:orders /etc/orders/app.properties
sudo chmod 0640 /etc/orders/app.properties  # Repair only the configuration file.
```

Deployment needs to set ownership and mode on the **new** file. A program that writes a temporary file and renames it over `app.properties` puts a different filesystem object at that name. The old file's mode does not transfer just because the pathname stays the same. Set the correct metadata on the replacement before making it visible to the service. Otherwise, requests can arrive while the new path points to a file that the service can't read.

### Set creation defaults deliberately

A **umask** is a process setting that removes permission bits from the mode requested when creating a file or directory. With ordinary mode inheritance and no default access control list, a program that requests `0666` for a regular file under `umask 077` gets `0600`. A directory requested as `0777` becomes `0700`. A mask cannot add bits and does not modify files that already exist.

Set the mask in the shell that launches the program, not in a separate deployment shell that never starts it. For a service managed by a launcher, configure the creation default where that launcher applies it to the service. Here a shell sets the mask before replacing itself with Java. Use a fresh lab state file to observe the effect; the Java code truncates an existing file rather than resetting its mode.

```bash
sudo -u orders sh -c 'umask 077; exec java -cp "$1" com.example.orders.OrdersPermissions' \
  orders-run "$PWD/out"
sudo stat -c '%a %U:%G %n' /var/lib/orders/startup.txt
```

If the ordinary bits look right, don't keep widening them. An **access control list**, or ACL, can define rules for additional named users or groups. A security policy such as SELinux can deny an operation beyond the ordinary mode check. A service can also have a different view of the filesystem, including a read-only mount where the host shell sees a writable path. Diagnose the actual restriction rather than weakening unrelated controls.

**Key points**
- An account change does not update the credentials of an already running process.
- Fix ownership or mode on the specific object, and apply the same rule to deployment replacements.
- A `umask` restricts new objects; it does not repair existing modes.
- When ordinary modes allow the operation, check additional policy and the service's filesystem view.

## What Linux Permissions Is NOT

```mermaid
flowchart TD
    A["Read-only configuration file"] --> B["Not protection of the directory entry"]
    A --> C["Not Java application authorization"]
    A --> D["Not a reason to run as root"]
```
1. `Read-only configuration file` means the chosen service identity lacks write access to the file's contents through ordinary permissions.
2. `Not protection of the directory entry` means you must separately protect the parent directory if the service must not remove or replace the name.
3. `Not Java application authorization` means file access is decided for the process, not separately for each person who calls its HTTP endpoints.
4. `Not a reason to run as root` means a failed open calls for diagnosing the service's access, not giving the application administrator privileges.

### Not protection against removal from a writable directory

Deleting a file removes a name from its parent directory. It is not a write to the file's contents. In an ordinary directory, write and search permission on the parent can let a process remove a read-only file from that directory. Additional rules can restrict deletion, but the file's missing write bit alone does not. The following exercise creates only disposable lab data and demonstrates the distinction.

```bash
sudo -u orders sh -c '
  demo_dir=$(mktemp -d /var/lib/orders/mode-demo.XXXXXX) || exit 1
  touch "$demo_dir/read-only.txt" || exit 1
  chmod 0400 "$demo_dir/read-only.txt" || exit 1
  rm -f "$demo_dir/read-only.txt" || exit 1  # Removal changes the parent directory.
  rmdir "$demo_dir"
'
```

This is why `orders` lacks write permission on `/etc/orders` as well as on `app.properties`. Conversely, it can remove entries from its own state directory, which is useful when it needs to replace generated state.

### Not authorization for application users

If Alice and Bob send requests to the same Java service, and it opens files under the same operating-system identity for both requests, Linux sees `orders` on both opens. The service must decide whether Alice or Bob may read a particular order. If an endpoint allows arbitrary file reads, the kernel can still allow it to read any configuration the service itself can read. File permissions limit the service account's reach; they do not interpret an application's users, roles, or records.

### Not a reason to run as root

`root` is the conventional name for UID `0`. It normally runs with broad privileges, including the ability to bypass basic file permission checks. Starting Java as `root` can make a broken permission test pass, while giving application bugs access to many more files. Use administrator rights for setup operations that require them, then start and verify the application as its dedicated account. A passing `sudo java` test is not evidence that the service is configured correctly.

**Key points**
- Protect the parent directory when a name must not be removed or replaced.
- File permissions constrain the process, not individual application users.
- Use administrator access to set up the service, not to hide a failed service-account check.

## Putting It All Together

For this deployment, the access contract is small enough to review before shipping. `root:orders` owns `/etc/orders` and `app.properties`, with modes `0710` and `0640`. The `orders` process can search the directory and read the file. `orders:orders` owns `/var/lib/orders` with mode `0700`, so the same process can create and update its own state without opening it to other ordinary accounts.

```mermaid
flowchart LR
    A["Deploy sets ownership and modes"] --> B["orders opens configuration"]
    B --> C["orders writes startup state"]
    C --> D["Verify configuration write denied"]
    D --> E["Release only if all checks pass"]
```
1. `Deploy sets ownership and modes` on the real release paths, including any configuration file that was replaced.
2. `orders opens configuration` as the service identity, proving that the path is searchable and the final file is readable.
3. `orders writes startup state` to its own directory, proving that the intentional write path works.
4. `Verify configuration write denied` checks that the service has not gained write access to the configuration while fixing the startup failure.
5. `Release only if all checks pass` treats both the expected successes and the expected denial as part of a correct deployment.

In the lab, run the startup sample and a separate permission probe as `orders`. The probe creates a fresh state file and checks its contents. It then tries to open the existing configuration for append without creating it or writing any bytes. Only `AccessDeniedException` passes the negative check.

Save the probe as `OrdersPermissionsGate.java`:

```java
package com.example.orders;

import java.io.IOException;
import java.nio.file.AccessDeniedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;

public final class OrdersPermissionsGate {

    public static void main(String[] args) throws IOException {
        Path config = Path.of("/etc/orders/app.properties");
        Path stateDir = Path.of("/var/lib/orders");
        Path probe = Files.createTempFile(stateDir, "permission-probe-", ".txt");
        try {
            String expected = "state write verified";
            Files.writeString(probe, expected);
            if (!expected.equals(Files.readString(probe))) {
                throw new IOException("State probe contents did not match");
            }
        } finally {
            Files.delete(probe);
        }

        try (var channel = Files.newByteChannel(config, StandardOpenOption.APPEND)) {
            throw new IllegalStateException("Unexpected configuration append access");
        } catch (AccessDeniedException expected) {
            System.out.println("Configuration append denied");
        }
    }
}
```

```bash
javac -d out OrdersPermissions.java OrdersPermissionsGate.java &&
  sudo -u orders java -cp "$PWD/out" com.example.orders.OrdersPermissions &&
  sudo -u orders java -cp "$PWD/out" com.example.orders.OrdersPermissionsGate ||
  exit 1
```

For a real deployment, verify that the launcher actually starts the service and that the expected operation gets the permission denial. A nonzero status alone can also mean `sudo` failed, the path was missing, or the filesystem was read-only. When a check surprises you, go back to the process identity, the requested operation, and the exact path. Keep the fix as narrow as the failure.

**Key points**
- Keep administrator-owned configuration separate from service-owned state.
- Verify both allowed and denied operations under the intended service identity.
- Diagnose permission failures by following the operation from the running process to the exact filesystem object.
