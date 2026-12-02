# Regular Expressions

Your job runner writes `job=8C21 status=FAILED message=quota exceeded`. You split the line on spaces, take the first three pieces, and ship a dashboard. The first incident exposes the mistake: the dashboard shows `quota` and drops `exceeded`.

You fix that by limiting the split, but the next incident exposes a different mistake. A line starts with `debug job=8C21`, and the dashboard accepts it as a record. The problem is no longer how to split the string. It is how to say which strings count as records in the first place.

Operators also paste notes such as `retry [job=8C21], then [job=1FAB]`. Those notes are not records. You still want to pull out both references without requiring the surrounding prose to follow any format.

The two jobs need different boundaries. For a record, every character must belong to the format. For a note, only the bracketed references must fit. Java lets you state the rules once and choose how much of the input must match.

**A regular expression is a text pattern that describes which sequences of characters can match and which parts of a match you want to extract.**

## Choose the Match Boundary

Java separates the expression from the act of matching. A `Pattern` is the compiled expression: Java has read the pattern text and prepared it for execution. A `Matcher` applies one `Pattern` to an input and keeps track of the search and its results.

A matcher's *region* is the range of input it can consume as part of a match. With transparent bounds enabled, lookarounds and boundary constructs can also inspect text outside that range. By default, the region is the entire input. Choose the matching method according to the boundary you want, not according to which method happens to return `true` on your first sample.

```mermaid
flowchart TD
    I["Input region"] --> M["matches: entire region"]
    I --> L["lookingAt: region start"]
    I --> F["find: next occurrence"]
```

1. **Input region** bounds the match span. For a new matcher over a string, it starts at index zero and ends at the string's length.
2. **matches: entire region** requires the expression to match from the start through the end. It accepts `[job=8C21]` but rejects `[job=8C21] was retried`.
3. **lookingAt: region start** requires a match at the start but permits remaining text. It accepts `[job=8C21] was retried` but rejects `retry [job=8C21]`.
4. **find: next occurrence** can begin after the region start. Repeated calls on the same matcher find both references in `retry [job=8C21], then [job=1FAB]`.

A *character class* is a set of characters to accept at one position. `[A-F0-9]` accepts uppercase hex digits. A *quantifier* says how many times the preceding part can match: `{4,12}` requires four through twelve. A *capturing group* marks part of the match for retrieval. `(?<job>[A-F0-9]{4,12})` captures the identifier under the name `job`.

The square brackets around a reference are literal text. Write `"\\["` in Java source: the Java string contains the two characters `\[`; the regex compiler interprets them as a literal `[`. The doubled backslash belongs to the Java string syntax, not to the expression the engine receives.

```java
package com.example.regex;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class JobReferences {
    private static final Pattern REFERENCE =
            Pattern.compile("\\[job=(?<job>[A-F0-9]{4,12})\\]");

    private JobReferences() {
    }

    public static boolean isOnlyReference(String text) {
        return REFERENCE.matcher(text).matches();
    }

    public static boolean startsWithReference(String text) {
        return REFERENCE.matcher(text).lookingAt();
    }

    public static List<Reference> in(String note) {
        Matcher matcher = REFERENCE.matcher(note);
        List<Reference> references = new ArrayList<>();
        while (matcher.find()) { // Reuse this matcher to advance through the note.
            references.add(new Reference(
                    matcher.group("job"), matcher.start(), matcher.end()));
        }
        return List.copyOf(references);
    }

    public record Reference(String job, int start, int end) {
    }
}
```

`start()` and `end()` give the boundaries of the whole reference, including the brackets. They are inclusive and exclusive, respectively, so `note.substring(start, end)` gets exactly the matched text. The indices count UTF-16 code units, the units Java `String` uses for indexing. Some Unicode characters, such as `🚀`, occupy two units. Do not pass these indices to a system that expects byte offsets.

`group("job")` returns just `8C21` for the first reference; `group()` returns `[job=8C21]`. Read those values after a successful call, before asking the matcher to search again. The next search changes its state. A `Reference` stores the values so callers do not have to keep a matcher alive.

**Key points**
- Use `matches()` to validate a whole region, `lookingAt()` for a prefix, and `find()` to search.
- A named group extracts a field without making callers count parentheses.
- Java string escaping and regex escaping are two separate steps.

## Parse the Whole Record

Write the wire format down before writing its expression. Here, a record has a `job=` identifier, one space, a `status=` value of `OK` or `FAILED`, one space, and a `message=` field of one to 160 characters. The message may contain spaces and equals signs, but not carriage returns or line feeds. The parser receives the record without its line terminator.

The order matters. You can let `message` contain spaces because it is the last field, so no later field needs those spaces as separators. If you move `message` into the middle, you need a new boundary rule, such as quoting or a length field. A longer expression cannot resolve an ambiguity in the format itself.

```mermaid
flowchart TD
    I["Record string"] --> C{"At most 384 units?"}
    C -->|"No"| R["Reject record"]
    C -->|"Yes"| V{"Whole record matches?"}
    V -->|"No"| R
    V -->|"Yes"| P["Copy three fields"]
```

1. **Record string** is one candidate record, already decoded into a Java string and separated from its line terminator.
2. **At most 384 units?** applies the Java string length limit before creating a matcher. If the answer is **No**, **Reject record** without running the expression.
3. If the answer is **Yes**, **Whole record matches?** checks the field names, order, separators, and values from start to finish. A **No** also goes to **Reject record**.
4. A **Yes** goes to **Copy three fields**. Read the named captures and return the job, status, and message as a Java record.

```java
package com.example.regex;

import java.util.Objects;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class JobLineParser {
    private static final int MAX_RECORD_UNITS = 384;

    private static final Pattern RECORD = Pattern.compile(
            "job=(?<job>[A-F0-9]{4,12})"
                    + " status=(?<status>OK|FAILED)"
                    + " message=(?<message>[^\\r\\n]{1,160})");

    public Optional<JobLine> parse(String line) {
        Objects.requireNonNull(line, "line");
        if (line.length() > MAX_RECORD_UNITS) {
            return Optional.empty();
        }

        Matcher matcher = RECORD.matcher(line);
        if (!matcher.matches()) { // A matching substring is not a valid record.
            return Optional.empty();
        }

        return Optional.of(new JobLine(
                matcher.group("job"),
                matcher.group("status"),
                matcher.group("message")));
    }

    public record JobLine(String job, String status, String message) {
    }
}
```

The `|` in `OK|FAILED` means either alternative may match. In `[^\\r\\n]`, the `^` immediately inside the class negates it: the class accepts a character other than carriage return or line feed. That is a specific framing rule, not a claim that the message excludes every Unicode separator. If the producer changes what counts as a line break, update the contract and its tests.

The two length limits answer different questions. `{1,160}` counts matches of the message's character class. A supplementary Unicode character such as `🚀` can match that class once while occupying two UTF-16 units. `line.length()` counts those units, so the whole-record cap leaves room for a 160-character message even if each character takes two units. Neither limit counts bytes on the wire.

A malformed record is an expected input result, so the parser returns `Optional.empty()`. A `null` argument is different: this method expects a string and reports a caller error with `Objects.requireNonNull`. Keeping those cases separate prevents a broken caller from looking like a burst of bad records.

**Key points**
- Write down field boundaries before encoding them in an expression.
- Validate with `matches()` before extracting named fields.
- Set limits in the units each layer actually measures: bytes, UTF-16 units, or regex character matches.

## Under the Hood

The Java compiler processes the escaping in the string literal. It does not validate the resulting regex. When the JVM initializes `JobLineParser`, the static field initializer calls `Pattern.compile(...)`. That initialization happens before the class's first active use, not necessarily at application startup. If the expression is malformed, `Pattern.compile` throws `PatternSyntaxException` during initialization, before the first record can be parsed.

In OpenJDK 25, the regex compiler turns the expression into a graph of matching operations. OpenJDK represents those operations with `Pattern.Node` and its subclasses. The graph is not a list of possible record strings; it encodes operations such as checking literal text, trying an alternative, repeating a character class, and recording a group's boundaries. Each operation can hand control to the next one. This compiled graph is reused; results belong to individual matchers.

```mermaid
sequenceDiagram
    participant C as Caller
    participant P as Parser
    participant R as Pattern
    participant M as Matcher
    participant N as Nodes
    C->>P: Trigger class initialization
    P->>R: Compile expression
    R-->>P: Return compiled pattern
    C->>P: Parse line
    P->>R: Request matcher
    R->>M: Create match state
    R-->>P: Return matcher
    P->>M: Call matches
    M->>N: Match from region start
    N-->>M: Report success
    M-->>P: Return true
    P->>M: Read named groups
    M-->>P: Return field strings
    P-->>C: Return Optional containing JobLine
```

1. **Caller** first uses **Parser**, which triggers class initialization if it has not already happened. That step prepares the shared expression before any instance can parse a line.
2. **Parser** calls `Pattern.compile`. **Pattern** builds the matching operations and capture metadata, then returns the compiled pattern for the static field.
3. **Caller** passes a line to **Parser**. On this success path, the string passes the length check, so **Parser** calls `Pattern.matcher(line)`.
4. **Pattern** creates a **Matcher** that refers to the compiled pattern and the input. The **Matcher** owns the mutable state, including the region and capture offsets. **Pattern** returns it to **Parser**.
5. **Parser** calls `matches()` on **Matcher**. **Matcher** asks the compiled **Nodes** to match at the start of the region, with the region end required.
6. **Nodes** check the text and record successful capture boundaries in **Matcher**. The match reaches the end of the region, so **Nodes** report success and **Matcher** returns `true` to **Parser**.
7. **Parser** asks **Matcher** for the named groups. **Matcher** uses the recorded boundaries to return the field strings. **Parser** constructs a `JobLine` and returns it to **Caller** inside an `Optional`.

The whole-record call has two distinct boundaries. `Matcher.matches()` goes through `Matcher.match(int, int)`, which calls the pattern's `matchRoot` starting at the region's first index. The final check is in `Pattern.LastNode`: in this mode, reaching it is not enough unless the current index also equals the region's end. That is why adding a trailing line feed makes the parser reject a record even though all three fields can be captured from the text before it.

A quantified part can allow several possible stopping points. If a later operation fails, the engine can return to an earlier choice and try another one. This is *backtracking*. A failed alternative must not leave its capture values in a successful alternative. In OpenJDK, group operations record and, where needed, restore offsets as the engine explores those choices. The matcher keeps start and end offsets in pairs in an array, including a pair for group zero, the whole match. It does not build a new string for every tentative capture.

`Matcher.find()` takes a different route. It calls `Matcher.search(int)` unless the next search index is beyond the region end. This uses the pattern's search entry point, `root`, rather than `matchRoot`. The search can start a match later in the region, including an empty match at the region end. After a nonempty match, the next `find()` starts at the previous end. After a zero-length match, it advances that index by one UTF-16 code unit before checking whether it is past the region end.

All of this runs on the calling thread. No regex worker takes over after you call `matches()` or `find()`. Different threads can share the immutable `Pattern`, while each uses its own `Matcher`. Sharing a matcher would share its input, search position, and capture state. Keeping one after you are done also keeps a reference to its input, which matters if a long-lived object holds a matcher that last searched a large string.

### See It Yourself

Run the demo in the final section under a debugger with JDK sources attached. Start at the `RECORD` initializer and step into `Pattern.compile(String)` to watch construction. Then stop in `java.util.regex.Matcher.matches()` and step into `match(int, int)` for a valid record. In `Pattern.LastNode.match`, compare the current index `i` with the matcher's region end, `to`. Repeat with the trailing line feed: the message class cannot consume it, so the final check cannot succeed. For the operator note, break in `Matcher.search(int)` instead and inspect the starting index on successive searches.

**Key points**
- The static initializer compiles the expression; each parse call that reaches matching creates fresh match state.
- `matches()` requires the region end; `find()` searches for a later start when needed.
- Captures are stored as offsets during matching, and execution stays on the calling thread.

## Keep Matching Work Bounded

A *greedy* quantifier tries to take as much as it can first. A *possessive* quantifier also takes as much as it can, but it does not give any of that text back to satisfy what comes after it. With `[A-Z]+Z`, greediness is useful: the repeated class can initially take the final `Z`, then give it back so the literal `Z` can match.

```mermaid
flowchart TD
    I["Read ABZ"] --> T["Consume ABZ"]
    T --> F["Suffix Z cannot match"]
    F -->|"Greedy +"| B["Give back Z"]
    B --> S["Suffix Z matches"]
    F -->|"Possessive ++"| N["No match"]
```

1. **Read ABZ** supplies the same input to both expressions, `[A-Z]+Z` and `[A-Z]++Z`.
2. **Consume ABZ** is the first choice in both cases. The repeated `[A-Z]` class accepts all three letters.
3. **Suffix Z cannot match** because the repetition has reached the end and left no character for the literal.
4. On the **Greedy +** branch, **Give back Z** leaves the repeated class matching `AB`. **Suffix Z matches** consumes the last character, so the entire input matches.
5. On the **Possessive ++** branch, the repetition cannot give back `Z`. **No match** is the result.

A frequent mistake is to repeat a group that already repeats the same characters. `(?:...)` groups operations without creating a capture. In `(?:[A-Z]+)+!`, the engine is told to match one or more runs of letters, even though, without a separator, those runs are indistinguishable from one run. `[A-Z]+!` says what you meant. If you use `[A-Z]++!`, it still recognizes the same tokens: no letter consumed by the repetition could have been the required `!`.

```java
package com.example.regex;

import java.util.regex.Pattern;

public final class QuantifierDemo {
    public static void main(String[] args) {
        String missingDelimiter = "ABCDEF";
        String completeToken = "ABCDEF!";

        Pattern overlapping = Pattern.compile("(?:[A-Z]+)+!"); // Redundant repetition.
        Pattern oneRun = Pattern.compile("[A-Z]+!");           // Same token format.
        Pattern noGiveback = Pattern.compile("[A-Z]++!");       // Letters cannot eat '!'.

        System.out.println(overlapping.matcher(missingDelimiter).matches()); // false
        System.out.println(oneRun.matcher(missingDelimiter).matches());      // false
        System.out.println(noGiveback.matcher(completeToken).matches());    // true

        System.out.println(Pattern.compile("[A-Z]+Z").matcher("ABZ").matches());  // true
        System.out.println(Pattern.compile("[A-Z]++Z").matcher("ABZ").matches()); // false
    }
}
```

Do not treat the example as a benchmark. An engine can optimize particular shapes. The design problem is that overlapping alternatives and repetitions can create many possible ways to match the same prefix. A failure near the end can force the engine to reconsider earlier choices before it can say `false`. Some expression shapes can also exhaust the Java thread's stack. A clean match on a short, valid sample does not test either failure mode.

In production, the first visible symptom may be unrelated requests waiting for CPU while several workers are matching bad records. If the caller uses `find()` to scan a long note, it may also have to consider many possible starting positions. Virtual threads do not reduce this work; matching still needs CPU. Java's `Pattern` and `Matcher` have no per-match timeout setting. Stopping a caller from waiting on a result does not establish that the matching thread has stopped.

Bound the input before handing it to the matcher. If the application owns the network or file reader, apply a byte or record-size limit there as well: `line.length()` runs only after a string has already been allocated. Put a separate limit on operator notes at their entry point; a record's limit should not silently truncate somebody's note. If a product must accept user-authored expressions, do not treat this parser's fixed-pattern design as a safe way to execute them.

For your own patterns, test the longest valid record and a near miss of the same size, such as a full message followed by a forbidden line feed. Watch parsing latency and rejection counts without logging raw message bodies. The counts tell you whether the data contract is breaking; the latency tells you how much work the parser is doing on those inputs.

**Key points**
- Remove ambiguous repetition before reaching for a possessive quantifier.
- Use a possessive quantifier only when later operations never need the text it consumes.
- Bound input before matching and test near misses as well as successes.

## What a Regular Expression Is NOT

```mermaid
flowchart TD
    D["What does the input mean?"] --> L["Literal text"] --> S["Use string methods or quote"]
    D --> N["Nested data"] --> P["Use a format parser"]
    D --> B["Business decision"] --> R["Use application rules"]
```

1. **What does the input mean?** asks whether the task is to compare literal characters, read a structured format, or make a decision about a parsed value.
2. **Literal text** should not be interpreted as regex instructions. **Use string methods or quote** means use a string method for a fully literal operation, or quote the dynamic part of a larger expression.
3. **Nested data** has structure inside structure. **Use a format parser** means handing that structure to a tool that knows the format's nesting and escaping rules.
4. **Business decision** depends on facts the text cannot establish. **Use application rules** means deciding what to do with validated data using the application's state and policy.

### A Literal Text API

A dot from a caller is usually a dot, not a wildcard. If the task is to look for `invoice.42`, `String.contains` answers it directly. If the literal must be part of a larger pattern, `Pattern.quote` protects just that part, leaving the surrounding regex instructions intact.

Replacement strings use a separate syntax. In a `Matcher` replacement, `$1` refers to capture group one and backslashes can escape characters. Use `Matcher.quoteReplacement` on data that should be inserted literally. Do not quote an intentional capture reference along with that data.

```java
package com.example.regex;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class LiteralTextDemo {
    public static void main(String[] args) {
        String label = "invoice.42";
        String note = "retry invoiceX42";

        System.out.println(Pattern.compile(label).matcher(note).find()); // true: dot is active.
        System.out.println(note.contains(label));                        // false: literal search.

        Pattern bracketedLabel =
                Pattern.compile("\\[label=" + Pattern.quote(label) + "\\]");
        System.out.println(bracketedLabel.matcher("[label=invoiceX42]").find()); // false

        Pattern message = Pattern.compile("(message=)[^\\r\\n]*");
        String record = "job=8C21 status=FAILED message=quota exceeded";
        String replacementBody = "$1 pending";

        System.out.println(message.matcher(record)
                .replaceFirst("$1" + replacementBody)); // Both occurrences of $1 expand.
        System.out.println(message.matcher(record)
                .replaceFirst("$1" + Matcher.quoteReplacement(replacementBody))); // Expand only the prefix.
    }
}
```

The last two lines illustrate why this mistake can pass a test with ordinary replacement text but corrupt a record containing a dollar sign:

```text
job=8C21 status=FAILED message=message= pending
job=8C21 status=FAILED message=$1 pending
```

### A Parser for Nested Data

Suppose the producer starts putting JSON in `message`. This lesson's record parser can still extract the message as text. Once you need a field inside that JSON, switch to a JSON parser. A `}` can close an object or appear inside a quoted string, and an object may contain other objects. Reading to the first closing brace does not distinguish those cases.

If you control the producer and structured data is becoming the norm, consider writing the entire record as JSON instead of putting JSON inside a custom text format. You give up the small fixed-format parser, but you stop maintaining two sets of escaping and framing rules.

### A Business Rule

`8C21` can have the right syntax without naming a job that exists. `FAILED` can be a valid status without making a retry safe. A retry decision may need the stored job state, the caller's permissions, and a check that the previous attempt did not already perform an irreversible operation.

Use matching to answer what the text says. Keep existence, authorization, and state checks in the application code that owns those decisions. The parser should not turn a syntactically valid operator note into an instruction to run anything.

**Key points**
- Prefer plain string methods when the whole operation is literal.
- Quote dynamic pattern text with `Pattern.quote` and literal replacement text with `Matcher.quoteReplacement`.
- Let format parsers read nested data and application code make business decisions.

## Putting It All Together

Treat incoming records and operator notes as separate inputs, even though both mention job identifiers. Route each input according to where it came from, not according to whether you manage to find a plausible identifier in it. Otherwise, a rejected record can find its way back into the system through the more permissive note search.

```mermaid
flowchart TD
    R["Runner record"] --> P["Whole record parser"]
    P -->|"Valid"| S["Job and status summary"]
    P -->|"Invalid"| E["Rejection notice"]
    N["Operator note"] --> F["Reference search"]
    F --> L["Reference list"]
```

1. **Runner record** is one candidate from the job runner. **Whole record parser** checks its length and validates its entire format.
2. The **Valid** branch prints a **Job and status summary**. The message has been parsed, but the summary deliberately does not log it.
3. The **Invalid** branch prints a **Rejection notice** without echoing the bad input or trying to recover an identifier from it.
4. **Operator note** goes to **Reference search**. That path allows surrounding prose and returns a **Reference list** in encounter order.

The demo checks the format boundaries as well as the successful parse. In particular, it checks that a known valid line becomes invalid when a line feed is appended, and that the message limit is not accidentally implemented as a UTF-16 length limit.

```java
package com.example.regex;

import java.util.List;

public final class RegexLessonDemo {
    public static void main(String[] args) {
        JobLineParser parser = new JobLineParser();
        String line = "job=8C21 status=FAILED message=quota exceeded";
        String prefix = "job=8C21 status=FAILED message=";
        String note = "retry [job=8C21], then [job=1FAB]";

        JobLineParser.JobLine parsed = parser.parse(line).orElseThrow();
        require(parsed.message().equals("quota exceeded"), "keep spaces in the message");
        require(parser.parse("debug " + line).isEmpty(), "reject a leading prefix");
        require(parser.parse(line + "\n").isEmpty(), "reject a trailing line feed");
        require(parser.parse(prefix).isEmpty(), "require a message");
        require(parser.parse(line.replace("8C21", "8c21")).isEmpty(), "require uppercase hex");
        require(parser.parse(prefix + "🚀".repeat(160)).isPresent(), "accept the message limit");
        require(parser.parse(prefix + "🚀".repeat(161)).isEmpty(), "reject overlong messages");

        require(JobReferences.isOnlyReference("[job=8C21]"), "match a whole reference");
        require(!JobReferences.isOnlyReference("[job=8C21] was retried"), "reject extra text");
        require(JobReferences.startsWithReference("[job=8C21] was retried"), "match a prefix");
        require(!JobReferences.startsWithReference(note), "do not search in prefix mode");
        require(JobReferences.in("[job=8C21000000000]").isEmpty(), "reject an overlong reference");

        List<JobReferences.Reference> references = JobReferences.in(note);
        List<String> jobs = references.stream().map(JobReferences.Reference::job).toList();
        require(jobs.equals(List.of("8C21", "1FAB")), "find both references in order");
        JobReferences.Reference first = references.getFirst();
        require(note.substring(first.start(), first.end()).equals("[job=8C21]"), "keep the span");

        showRecord(parser, line);
        showRecord(parser, line + "\n");
        System.out.println("references=" + jobs);
    }

    private static void showRecord(JobLineParser parser, String line) {
        parser.parse(line).ifPresentOrElse(
                record -> System.out.printf("job=%s status=%s%n", record.job(), record.status()),
                () -> System.out.println("rejected: invalid record"));
    }

    private static void require(boolean condition, String description) {
        if (!condition) {
            throw new AssertionError(description);
        }
    }
}
```

Save each public class in the matching `.java` file under `src/com/example/regex/`. From the parent of `src`, compile and run with Java 25:

```bash
mkdir -p out
javac -encoding UTF-8 -d out src/com/example/regex/*.java
java -cp out com.example.regex.RegexLessonDemo
```

```text
job=8C21 status=FAILED
rejected: invalid record
references=[8C21, 1FAB]
```

The important result is not that one regex can find job identifiers. It is that the code makes two different promises: the parser accepts only a whole record, and the search returns only explicitly bracketed references. You can change the record contract without changing how operators write notes, and you can test what each path refuses to accept.

**Key points**
- Route strict parsing and free-form search according to the input contract.
- Test what is rejected, what is captured, and where each match begins and ends.
- Return parsed values rather than exposing mutable matcher state.
