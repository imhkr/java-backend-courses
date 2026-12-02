# The Filesystem and Navigation

The `orders-api` service starts on your laptop but fails on a Linux server. It launches with `java -jar /opt/orders-api/orders-api.jar`, then reports that it cannot find `config/orders.properties`. You check `/opt/orders-api/config/orders.properties`. The file is there.

The missing piece is the **current working directory**: the directory a running program uses as its starting point for names like `config/orders.properties`. The Java program started in `/tmp`, so that name leads to `/tmp/config/orders.properties`. The location of the JAR does not change the starting point.

You reproduce the failure from `/tmp`, then run the same command from `/opt/orders-api`. It works. That gives you a diagnosis, but it is still easy for someone to launch the same application from the wrong directory next week.

You change the deployment to pass `/etc/orders-api/orders.properties` as the configuration location. Now the application can start from either directory. When you need to investigate again, you know how to check where the program started, which name it tried to open, and whether that name leads somewhere unexpected.

**A filesystem organizes files and directories into a hierarchy that programs navigate using names called paths.**

## Start From a Known Place

A **file** stores data, such as the bytes of a Java archive or a configuration file. A **directory** holds named entries for files and other directories. A **path** tells Linux which names to follow. In `/opt/orders-api/orders-api.jar`, the slashes separate the names `opt`, `orders-api`, and `orders-api.jar`.

A path that begins with `/` is an **absolute path**. It starts at `/`, the root directory visible to the process. A path that does not begin with `/` is a **relative path**. For the ordinary file operations in this lesson, it starts at the process’s current working directory. The same relative path can name different files in different processes.

```mermaid
flowchart TD
    ROOT["/"]
    OPT["/opt"]
    APP["/opt/orders-api"]
    LOCAL["/opt/orders-api/config/orders.properties"]
    ETC["/etc"]
    DEPLOYED["/etc/orders-api/orders.properties"]
    ROOT --> OPT
    OPT --> APP
    APP -->|"config/orders.properties"| LOCAL
    ROOT --> ETC
    ETC -->|"orders-api/orders.properties"| DEPLOYED
```
1. `/` is the starting point for both absolute paths. Following `opt` from there takes you to `/opt`.
2. Following `orders-api` from `/opt` takes you to `/opt/orders-api`, the application directory.
3. Starting in `/opt/orders-api`, the relative path `config/orders.properties` goes through `config` to `/opt/orders-api/config/orders.properties`, the local copy.
4. Starting again at `/` and following `etc` takes you to `/etc`, a conventional place for machine configuration.
5. Following `orders-api/orders.properties` from `/etc` leads to `/etc/orders-api/orders.properties`, the deployment copy. It is not necessarily the same file as the local copy.

### Ask Where You Are Before Moving

A **shell** is the program that reads your commands and runs them. The examples use Bash on Linux. Run this first block in an interactive Bash session. `pwd` prints the current working directory, `ls` lists entries, and `cd` changes the shell’s working directory. A directory listing is not a move: only `cd` changes where your subsequent relative paths start.

```bash
pwd
ls -la -- .
cd -- /tmp
pwd
cd -- ..
pwd
cd -   # Return to the previous working directory.
```

In a filesystem lookup, `.` means the current directory and `..` means its parent; at `/`, the parent is still `/`. Bash’s default `cd -L` handles `..` logically, so `cd ..` after entering through a symlink can go to the parent of the logical path. Use `cd -P -- ..` to go to the physical parent. `cd -` is different: it returns to the shell’s previous working directory, which need not be a parent. In `ls -la`, `-l` asks for a long listing and `-a` includes entries whose names begin with `.`, including `.` and `..`. The `--` ends option handling so a following operand is not mistaken for an option.

Your **home directory** is the account’s usual starting place for personal files. `cd` with no argument uses the shell’s `HOME` variable. An unquoted `~` at the beginning of a shell word normally expands to the home directory; it is Bash, not the filesystem, doing the substitution. So `cd ~/projects` can work at a prompt, but passing the literal string `~/projects` to a Java path API does not perform that expansion.

### Build a Workspace You Can Inspect

Run the remaining examples in the same Bash session unless a command explicitly starts a child shell. This setup creates a fresh directory and saves its path in the shell variable `lab`. `mktemp -d` chooses an unused name and creates the directory; `mkdir -p` creates the requested directories and their missing parents. The `printf` command writes sample text, and `>` sends it to the named file. Use these commands only in the fresh practice directory.

```bash
lab="$(mktemp -d /tmp/orders-api-lab.XXXXXXXXXX)"
mkdir -p -- "$lab/orders-api/config" "$lab/empty" "$lab/deploy/config"
printf 'region=local\n' > "$lab/orders-api/config/orders.properties"
printf 'region=eu-west-1\n' > "$lab/deploy/config/orders.properties"

cd -- "$lab/orders-api" && pwd && ls -la -- config
```

`"$lab/orders-api"` is one argument even if the path contains spaces. `&&` runs the next command only if the previous command succeeds. Here that matters because a failed `cd` would otherwise leave you listing `config` from wherever you were before.

Keep the directory names readable. `app`, `config`, and `data` tell a teammate more than `stuff`, `new`, and `old2`. On a typical Linux filesystem, names are case-sensitive: `Config` and `config` can be different entries. Use the spelling you find on the machine, not the spelling that happened to work on your laptop.

**Key points**
- Absolute paths start at `/`; ordinary relative file paths start at the current working directory.
- `pwd` shows where you are, `ls` shows what is there, and `cd` moves the shell.
- `.` means here, `..` means parent, and `cd -` means the previous working directory.
- Quote expanded paths so spaces do not turn one path into several arguments.

## Make the Java Program’s Starting Point Explicit

A **process** is a running instance of a program. The shell has a working directory, and a program it starts normally inherits that directory. A Java archive, or **JAR**, is a file containing Java classes and possibly resources. An absolute path to a JAR tells the Java launcher where to find that archive. It tells the application nothing about where to look for other files.

```mermaid
flowchart TD
    SHELL["Shell in the empty directory"]
    JAVA["Java process in the empty directory"]
    JAR["Program archive under orders-api"]
    REL["Relative path under the empty directory"]
    ABS["Absolute path under deploy/config"]
    SHELL -->|"Starts Java"| JAVA
    JAVA -->|"Loads code from"| JAR
    JAVA -->|"Opens relative configuration"| REL
    JAVA -->|"Opens explicit configuration"| ABS
```
1. The Shell in the empty directory starts the Java process in the empty directory. The process inherits that starting point from the shell.
2. The Java process loads code from the Program archive under orders-api. Finding the archive does not move the process into that directory.
3. If the application uses a relative configuration path, the Java process tries the Relative path under the empty directory. It cannot find the practice configuration there.
4. If the application instead receives an absolute configuration path, the Java process uses the Absolute path under deploy/config, independent of where it inherited its working directory.

Save the first example as `WorkingDirectoryConfig.java` and the second as `ExplicitConfig.java`, both in the practice directory. Each program reads a one-line text file. The first program assumes it was started from the right place.

```java
package com.example.navigation;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class WorkingDirectoryConfig {
    public static void main(String[] arguments) throws IOException {
        Path configPath = Path.of("config", "orders.properties"); // Depends on the launch directory.
        System.out.println("Looking at " + configPath.toAbsolutePath());
        System.out.print(Files.readString(configPath));
    }
}
```

`Path.of` builds a `Path`, Java’s representation of a filesystem path. It does not check that the file exists. `toAbsolutePath()` gives you an absolute form for diagnostics; it does not prove that the file can be opened. `Files.readString` is the operation that tries to read it.

For the deployed version, take the location from the caller and reject relative input if your contract is that the location must not depend on the launch directory. The file is still outside the application artifact, so the same build can read a different configuration in each environment.

```java
package com.example.navigation;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class ExplicitConfig {
    public static void main(String[] arguments) throws IOException {
        if (arguments.length != 1) {
            throw new IllegalArgumentException("Pass one absolute configuration path");
        }

        Path configPath = Path.of(arguments[0]);
        if (!configPath.isAbsolute()) { // Keep the launch directory out of the contract.
            throw new IllegalArgumentException("Configuration path must be absolute: " + configPath);
        }

        System.out.println("Looking at " + configPath);
        System.out.print(Files.readString(configPath));
    }
}
```

With a Java 25 JDK available, compile the examples and package each one as a runnable JAR. `javac -d` puts the compiled classes in the requested output directory. `jar --main-class` records which class runs when you use `java -jar`.

```bash
mkdir -p -- "$lab/classes"
javac -d "$lab/classes" "$lab/WorkingDirectoryConfig.java" "$lab/ExplicitConfig.java"

jar --create --file "$lab/orders-api/orders-api.jar" \
    --main-class com.example.navigation.WorkingDirectoryConfig \
    -C "$lab/classes" com/example/navigation/WorkingDirectoryConfig.class

jar --create --file "$lab/orders-api/orders-api-explicit.jar" \
    --main-class com.example.navigation.ExplicitConfig \
    -C "$lab/classes" com/example/navigation/ExplicitConfig.class

(cd -- "$lab/orders-api" && java -jar "$lab/orders-api/orders-api.jar")
(cd -- "$lab/empty" && java -jar "$lab/orders-api/orders-api.jar") # Expected failure.
(cd -- "$lab/empty" && java -jar "$lab/orders-api/orders-api-explicit.jar" \
    "$lab/deploy/config/orders.properties")
```

The first run prints a lookup path under `orders-api/config` and reads `region=local`. The second prints a lookup path under `empty/config` and throws `NoSuchFileException`. The third reads `region=eu-west-1` from `deploy/config`. The parentheses group commands in a **subshell**, a separate shell execution context, so these changes of directory do not move the interactive shell you started from.

An absolute-path contract is appropriate for a deployed service whose operating directory can vary. For a command-line tool meant to process whichever project you are standing in, relative paths may be exactly what users want. The design question is whether the working directory is deliberate input or an accidental dependency.

**Key points**
- Running an archive by absolute path does not change the Java process’s working directory.
- `Path.of` describes a path; opening or reading determines whether it is usable.
- Pass configuration paths explicitly when launch-directory independence is a requirement.
- Use relative paths intentionally for tools that operate on the caller’s current directory.

## Under the Hood

The **kernel** is the part of Linux that manages resources and carries out requests from programs. A **system call** is how a program asks the kernel to do something such as change directories or open a file. Linux uses its **Virtual Filesystem**, or **VFS**, to resolve names through one interface even when different directories are backed by different filesystem implementations.

Consider `cd -- "$lab/orders-api"` followed by the first Java example. There are two distinct filesystem operations: changing the shell’s starting directory and opening a file from the resulting starting directory. The launcher also opens the JAR, but that action does not update the process’s working directory.

```mermaid
sequenceDiagram
    participant SH as Bash
    participant VK as Linux VFS
    participant JV as JVM
    SH->>VK: chdir to orders-api
    VK-->>SH: Working directory updated
    SH->>JV: Launch Java in that directory
    JV->>VK: Open config/orders.properties
    VK-->>JV: File descriptor or error
```
1. Bash asks Linux VFS to `chdir` to `orders-api`. Bash expands `"$lab/orders-api"` first and passes the resulting path to the kernel.
2. Linux VFS resolves the directory name and updates the working directory on success. Bash is still in its old directory if the call fails.
3. Bash launches the JVM. The new Java process already has the launch directory when Java application code starts.
4. The JVM, through the default filesystem provider, asks Linux VFS to open `config/orders.properties`. The path is relative, so lookup begins from the inherited working directory.
5. Linux VFS returns a file descriptor or an error. A file descriptor is a number the process can use to refer to the open file. Java reads and closes the file on success or reports an exception on failure.

### What `cd` Changes

`cd` is a **built-in**: Bash runs it within the shell, rather than launching a separate executable to change directories. A separate process could change its own working directory, but that would not move the shell waiting at your prompt. This is also why `bash -c 'cd /tmp'` does not move the parent shell.

On Linux, the successful `chdir` system call changes the kernel’s reference to the current directory. That reference is not just a string like `/tmp`; it identifies a directory entry and the attachment of the filesystem that contains it. Bash separately maintains `PWD`, a shell variable containing its idea of the directory name. If another process renames the directory, those two ways of describing your location can diverge.

When Bash starts `java` as an external command, the child inherits the working directory. Starting the Java executable replaces the child’s program image, not its working directory. By the time `main` runs, neither `Path.of` nor the JAR launcher needs to set a starting directory. For the synchronous read in this example, the Java thread executing `main` waits for the file operation to finish.

### How Linux Walks a Path

Linux starts an ordinary relative lookup at the process’s working directory. It starts an absolute lookup at the process’s root. The kernel resolves `config` first, checks that lookup can continue through it as a directory, then resolves `orders.properties` within it. If `config` is missing, lookup stops there; it never reaches the final component. If `config` exists but is a regular file, lookup cannot continue through it as a directory.

An **inode** is a filesystem object that holds information about a file or directory, such as its type and metadata. A **directory entry**, or **dentry** in the VFS, is the kernel’s representation of a name in a parent directory. The kernel caches these lookups, including some lookups for missing names, so it does not need to go to storage for every repeated path component. A warm cache can make repeated tests look cheap even when a cold lookup requires work from local storage or a remote server.

A **symbolic link**, or **symlink**, is an entry that stores another path. During an ordinary open, Linux follows a symlink it encounters. A relative target is interpreted from the directory containing the link, not from the caller’s working directory. Following the link may lead to a missing target. A directory listing can therefore show a named entry that an ordinary file open still cannot reach.

A **mount** makes a filesystem or part of one accessible at a location in the visible tree. Most mount points are directories, but Linux can also bind-mount a file onto another file. When lookup reaches a mount point, it uses the mounted object instead of the object covered by the mount. The path does not tell you whether the bytes come from local disk, a network filesystem, or a directory made visible to a container. This is one reason a path can have the same spelling in two environments and still reach different storage.

### See It Yourself

`type` tells you how Bash resolves a command. `pwd -P` prints a physical path without keeping symbolic links in its spelling. If `strace` is installed and permitted on your Linux machine, it can show the actual system calls. This command traces the Bash process it starts and follows its children with `-f`. The `-e` list limits the trace to directory changes and common file-open calls.

```bash
type cd
pwd -P

strace -f -e trace=chdir,open,openat \
    bash -c 'cd -- "$1" && exec java -jar "$2"' \
    bash "$lab/empty" "$lab/orders-api/orders-api.jar"
```

The first `bash` after the command string supplies the child shell’s `$0`; the two paths become `$1` and `$2`. `exec` replaces that Bash process with Java after the `cd`. Look for the successful `chdir` to `empty`, then for an open referring to `config/orders.properties` and the error `ENOENT`, Linux’s indication that a required name does not exist. The JVM opens other files while starting, so look for the application filename rather than assuming the first open is yours.

**Key points**
- Bash changes its own directory with `cd`; a child program cannot move its parent shell that way.
- Linux walks path components in order and may cross symbolic links and mount points.
- A cached name lookup and a successful file read are different operations.
- Trace the open itself when a printed path does not explain the failure.

## Diagnose Navigation Failures Before Changing Anything

On a server, start with observation. A wrong directory, a missing name, a broken symlink, and a permissions failure can all surface as “configuration failed to load” in application logs. They call for different fixes. Recreating a file before you know which path the process used can put a second copy in the wrong place and make the next incident harder to diagnose.

```mermaid
flowchart TD
    FAIL["Configuration read failed"]
    START["Confirm the process and its starting point"]
    LOOK["Inspect the exact path and its parents"]
    MISSING["A component is missing or points nowhere"]
    DENIED["Lookup or opening is denied"]
    OTHER["The path opens but loading still fails"]
    FAIL --> START
    START --> LOOK
    LOOK --> MISSING
    LOOK --> DENIED
    LOOK --> OTHER
```
1. When Configuration read failed, capture the actual path and error from the application rather than guessing from the expected layout.
2. At Confirm the process and its starting point, identify the Java process that failed. Your login shell’s directory is not evidence of the service’s directory.
3. At Inspect the exact path and its parents, check the name one component at a time. Confirm spelling, symlink targets, and which environment you are inspecting.
4. If A component is missing or points nowhere, correct the filename, deployment layout, or link target that made the lookup fail.
5. If Lookup or opening is denied, investigate the service account’s access. Finding the file from your own account does not establish that another account can open it.
6. If The path opens but loading still fails, investigate the file contents or a later read failure. Successful navigation does not validate configuration syntax.

### Stop When a Directory Change Fails

Here is a common diagnostic mistake. The first `cd` is deliberately aimed at a directory the practice setup did not create. The standalone `ls` still runs and might display a real configuration from the old directory.

```bash
cd -- "$lab/old-release"
ls -la -- config   # Wrong: this still runs after a failed cd.
```

Tie the listing to a successful change and print the location when comparing machines. In scripts, run every dependent operation only after the directory check has succeeded. This matters even for read-only diagnostics: a convincing listing from the wrong release can send an incident in the wrong direction.

```bash
cd -- "$lab/orders-api" && pwd -P && ls -la -- config
```

### Compare the Shell’s Path With the Physical Path

Release directories often sit behind a symlink named `current`. Create one inside the practice directory. `ln -s` creates a symbolic link; here `release-42` is stored as a relative target.

```bash
mkdir -p -- "$lab/releases/release-42"
ln -s -- release-42 "$lab/releases/current"

ls -ld -- "$lab/releases/current"
(cd -- "$lab/releases/current" && pwd -L && pwd -P)
```

`ls -ld` describes the link entry itself instead of listing a directory’s contents. `pwd -L` asks Bash for the **logical** path, which preserves the link spelling in this example and ends in `releases/current`. `pwd -P` asks for the physical path and ends in `releases/release-42`. Both describe where you arrived, but the physical name helps identify the release directory the shell actually entered.

Retargeting `current` later does not move a process that already entered the old release. A new lookup through `current` can reach the new release while the old process still uses its original working directory for relative paths. When comparing configuration during a rollout, ask whether the process opened the file through `current` or relative to its inherited directory.

### Check the Running Process’s View

Linux exposes process information through `/proc`, a special filesystem maintained by the kernel. A **PID** is a process identifier. If you have the Java process’s PID and your account is allowed to inspect it, `/proc/<pid>/cwd` exposes its working directory. `/proc/<pid>/root` gives a way to inspect paths from that process’s root. The example below uses the current Bash process, whose PID is `$$`; substitute the actual, live Java PID when diagnosing a service.

```bash
service_pid=$$
readlink -- "/proc/$service_pid/cwd"
ls -ld -- "/proc/$service_pid/root/etc"
```

An absolute `/etc` in a container can refer to a different directory from `/etc` in the host shell. Inspect from the service’s environment when possible. If access to `/proc` is restricted, do not treat a failed inspection as evidence that the service path is missing.

Under load, avoid starting with a recursive listing of an entire data tree. Large directories can generate many metadata operations, and a mounted directory can turn a broad search into remote requests. A slow or unresponsive mount can also make a simple file open wait on the application thread doing the read. Start with the exact path and its immediate parent. For configuration that is fixed until restart, reading it once at startup both exposes failures earlier and avoids adding filesystem work to every request.

**Key points**
- Stop a command chain when `cd` fails so you do not inspect the wrong directory.
- Use logical and physical paths to distinguish a release link from the directory it targets.
- Check the working directory and root of the failing process, not just your shell.
- Inspect a narrow path first; recursive walks can add unnecessary load.

## What Filesystem Navigation Is NOT

Most navigation mistakes come from treating a clue as proof. An absolute name gives you a starting point, a display gives you a spelling, and a listing gives you evidence that some names are visible. None of them alone guarantees that the application can read the intended file.

```mermaid
flowchart LR
    ABS["Absolute path"] --> ROOT["Starts at this process's root"]
    LIST["Listed name"] --> ENTRY["Shows an entry in this view"]
    TEXT["Clean-looking path"] --> LOOKUP["Still requires filesystem lookup"]
```
1. Absolute path leads to Starts at this process’s root: the name is independent of the working directory, not independent of the process’s environment.
2. Listed name leads to Shows an entry in this view: a listing can show a link even if the link’s target is missing, and it does not prove that the service can open that target.
3. Clean-looking path leads to Still requires filesystem lookup: simplifying the text is a different operation from following the name on disk.

### Not a Machine-Independent Address

`/etc/orders-api/orders.properties` is an absolute path, not an address shared by every Linux host or container. Two processes can see different directory trees. Two machines can have the same tree layout but different file contents. An absolute path removes one variable—the working directory—not the rest of the deployment environment.

Use a stable location within each environment and let deployment supply that location. If you compare two running services, check each service’s view before assuming identical path strings imply identical configuration.

### Not Proof That a File Can Be Read

A symlink with a missing target is called a **dangling symlink**. You can create one safely in the practice directory. `readlink` prints the text stored in the link, not proof that the target exists.

```bash
ln -s -- missing.properties "$lab/deploy/config/preview.properties"
ls -ld -- "$lab/deploy/config/preview.properties"
readlink -- "$lab/deploy/config/preview.properties"
cat -- "$lab/deploy/config/preview.properties" # Expected failure: target is missing.
```

The first listing shows the link entry; the read fails when Linux follows it. Even when the target exists, a prior existence check cannot guarantee a later open: deployments can change names and links between the two operations. Have the application handle failure from the read itself, and use listings to diagnose that failure rather than to promise it cannot happen.

### Not the Same as Simplifying a String

**Lexical normalization** simplifies the components of a path without consulting the filesystem. Java’s `Path.normalize()` can remove a name followed by `..` without checking whether that name is a symlink. Linux, by contrast, can follow the link and then interpret `..` from the resolved directory. The difference is visible with the release link from the previous section.

```bash
mkdir -p -- "$lab/shared/releases/release-43"
ln -s -- ../shared/releases/release-43 "$lab/releases/next"

(cd -P -- "$lab/releases/next/.." && pwd -P)
(cd -P -- "$lab/releases" && pwd -P) # Where deleting next/.. as text would lead.
```

The first command ends in `shared/releases`: it follows `next` into `release-43` before taking the parent. The second ends in `releases` directly under the practice directory. Bash’s `cd -P` uses physical directory traversal for this comparison. In Java, `Path.toRealPath()` consults the filesystem and follows symlinks by default, but requires an existing path. Neither cleanup of the path string nor a successful lookup now guarantees that a later open still reaches the same object.

**Key points**
- An absolute path is independent of the working directory, not of the process’s root.
- A listing can show a name you cannot open.
- Simplifying path text can change its meaning when symlinks are involved.

## Putting It All Together

Return to the original failure. The launch command found the archive under `/opt/orders-api`. The application’s configuration read failed because it opened a different path than the operator expected. The useful fix was not to add a second copy under `/tmp`. It was to make the configuration location part of how the service is launched.

```mermaid
flowchart TD
    REPORT["Capture the failed file read"]
    CONTEXT["Identify the process's directory and root"]
    RESOLVE["Resolve and inspect the named path"]
    FIX["Pass the intended absolute path"]
    VERIFY["Start Java from another directory"]
    REPORT --> CONTEXT
    CONTEXT --> RESOLVE
    RESOLVE --> FIX
    FIX --> VERIFY
```
1. Capture the failed file read by recording the exception and the path the application tried to open.
2. Identify the process’s directory and root so you interpret the path from the application’s point of view.
3. Resolve and inspect the named path, including parent directories and symlinks, to distinguish a wrong starting point from a missing or inaccessible file.
4. Pass the intended absolute path when deployment, not the caller’s current directory, owns the configuration choice.
5. Start Java from another directory and verify that it still reads the same configuration. Varying the working directory tests the contract you just changed.

Use the practice archive to verify both launch directories with the same deployment argument. The two subshells choose different starting points without changing your interactive shell. Each run should report the same configuration path and print `region=eu-west-1`.

```bash
archive="$lab/orders-api/orders-api-explicit.jar"
deployment_config="$lab/deploy/config/orders.properties"

(cd -- "$lab/orders-api" && java -jar "$archive" "$deployment_config")
(cd -- "$lab/empty" && java -jar "$archive" "$deployment_config")
```

In the real service, the deployment would supply `/etc/orders-api/orders.properties` and run as the intended service account. Log enough of the chosen path and the failure to diagnose startup, but do not dump configuration contents just to prove that the file opened. The example prints a harmless region so you can see which copy was read; production configuration can contain sensitive values.

Keep the same order when working at a shell: establish where you are, name the directory or file precisely, and check the operation that matters. When a command succeeds from one directory and fails from another, compare the paths it opens before changing the files on disk.

**Key points**
- Diagnose a file failure from the failing process’s point of view.
- Verify launch-directory independence by running from more than one directory.
- Report the chosen path and the error, not the contents of production configuration.
